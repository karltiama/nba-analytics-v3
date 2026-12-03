# Fail-closed freeze defaults. Explicit tfvars values always win (merge last).
# Missing DATA_MODE / OFFSEASON_MODE / CRON_DRY_RUN must not become live_api / 0 / 0.
locals {
  ingestion_freeze_defaults = {
    DATA_MODE      = "replay"
    OFFSEASON_MODE = "1"
    CRON_DRY_RUN   = "1"
  }

  # Per-family activation. Global live alone cannot ENABLED-thaw any family.
  # The lock still forces every schedule and queue mapping DISABLED unless the
  # name is on the allowlist. player_props is allowlisted for the five existing
  # collection schedules, and its queue mapping follows that same name.
  # A family flag in tfvars cannot add a name.
  ingestion_schedule_lock = true
  essential_ingestion_schedule_allowlist = toset([
    "nightly",
    "scoreboard",
    "game_status_sync",
    "player_props",
  ])
  family_schedule_enabled = {
    nightly          = var.live_ingestion_enabled && var.nightly_execution_enabled
    odds             = var.live_ingestion_enabled && var.odds_execution_enabled
    injuries         = var.live_ingestion_enabled && var.injuries_execution_enabled
    player_props     = var.live_ingestion_enabled && var.player_props_execution_enabled
    boxscore         = var.live_ingestion_enabled && var.boxscore_execution_enabled
    game_status_sync = var.live_ingestion_enabled && var.game_status_sync_execution_enabled
    postgame         = var.live_ingestion_enabled && var.postgame_execution_enabled
    shadow           = var.live_ingestion_enabled && var.shadow_execution_enabled
    scoreboard       = var.live_ingestion_enabled && var.scoreboard_execution_enabled
  }
  nightly_schedule_state            = contains(local.essential_ingestion_schedule_allowlist, "nightly") ? "ENABLED" : (local.ingestion_schedule_lock ? "DISABLED" : (local.family_schedule_enabled.nightly ? "ENABLED" : "DISABLED"))
  odds_schedule_state               = contains(local.essential_ingestion_schedule_allowlist, "odds") ? "ENABLED" : (local.ingestion_schedule_lock ? "DISABLED" : (local.family_schedule_enabled.odds ? "ENABLED" : "DISABLED"))
  injuries_schedule_state           = contains(local.essential_ingestion_schedule_allowlist, "injuries") ? "ENABLED" : (local.ingestion_schedule_lock ? "DISABLED" : (local.family_schedule_enabled.injuries ? "ENABLED" : "DISABLED"))
  player_props_schedule_state       = contains(local.essential_ingestion_schedule_allowlist, "player_props") ? "ENABLED" : (local.ingestion_schedule_lock ? "DISABLED" : (local.family_schedule_enabled.player_props ? "ENABLED" : "DISABLED"))
  boxscore_schedule_state           = contains(local.essential_ingestion_schedule_allowlist, "boxscore") ? "ENABLED" : (local.ingestion_schedule_lock ? "DISABLED" : (local.family_schedule_enabled.boxscore ? "ENABLED" : "DISABLED"))
  game_status_sync_schedule_state   = contains(local.essential_ingestion_schedule_allowlist, "game_status_sync") ? "ENABLED" : (local.ingestion_schedule_lock ? "DISABLED" : (local.family_schedule_enabled.game_status_sync ? "ENABLED" : "DISABLED"))
  shadow_schedule_state             = contains(local.essential_ingestion_schedule_allowlist, "shadow") ? "ENABLED" : (local.ingestion_schedule_lock ? "DISABLED" : (local.family_schedule_enabled.shadow ? "ENABLED" : "DISABLED"))
  scoreboard_schedule_state         = contains(local.essential_ingestion_schedule_allowlist, "scoreboard") ? "ENABLED" : (local.ingestion_schedule_lock ? "DISABLED" : (local.family_schedule_enabled.scoreboard ? "ENABLED" : "DISABLED"))
  nightly_bdl_certified_code_sha256 = "WHex/l6673JobQEDh0aIXZfu86UjG1ntmM29hAE5gV0="
  # The shared lambda_env login is the privileged role. Nightly keeps the
  # restricted ingestion login supplied only by nightly_lambda_env.
  nightly_database_url = lookup(var.nightly_lambda_env, "SUPABASE_DB_URL", "")

  player_props_bundle_hash = data.archive_file.player_props.output_base64sha256
}

variable "nightly_lambda_env" {
  description = "Nightly database identity. SUPABASE_DB_URL must be the court_context_ingestion login. Other nightly settings stay in lambda_env."
  type        = map(string)
  default     = {}
  sensitive   = true
}

# Package from deterministic .package bundle (esbuild). Build with:
#   npm run build:ingestion-lambdas
data "archive_file" "nightly_bdl" {
  type        = "zip"
  source_dir  = "${path.module}/../lambda/nightly-bdl-updater/.package"
  output_path = "${path.module}/nightly-bdl-updater.zip"
  excludes    = ["*.zip", "*.map", "rollback", "rollback/**", "node_modules", "node_modules/**"]
}

data "aws_lambda_function" "nightly_bdl_live" {
  function_name = var.lambda_function_name
}

resource "aws_lambda_function" "nightly_bdl_updater" {
  filename         = data.archive_file.nightly_bdl.output_path
  function_name    = var.lambda_function_name
  role             = aws_iam_role.lambda_nightly_bdl_execution.arn
  handler          = "dist/index.handler"
  runtime          = "nodejs22.x"
  timeout          = var.lambda_timeout
  memory_size      = var.lambda_memory_size
  source_code_hash = data.archive_file.nightly_bdl.output_base64sha256

  # The plan may replace the deployed F7.3 package with this directory's archive.
  # Any other live hash fails the plan.
  lifecycle {
    precondition {
      condition = contains([
        local.nightly_bdl_certified_code_sha256,
        data.archive_file.nightly_bdl.output_base64sha256,
      ], data.aws_lambda_function.nightly_bdl_live.code_sha256)
      error_message = "nightly-bdl-updater CodeSha256 is not the certified package or this prepared archive."
    }
    precondition {
      condition     = can(regex("^postgres(ql)?://court_context_ingestion[.:]", local.nightly_database_url))
      error_message = "nightly_lambda_env.SUPABASE_DB_URL must use the court_context_ingestion login."
    }
    precondition {
      condition     = var.nba_data_bucket_name == "nba-analytics-data-260029269390" && trim(var.nba_raw_prefix, "/") == "raw"
      error_message = "nightly recovery archive requires the existing raw acquisition bucket."
    }
  }

  environment {
    variables = merge(
      local.ingestion_freeze_defaults,
      local.bdl_rate_limit_env,
      var.lambda_env,
      {
        # Last merge wins over the privileged URL in lambda_env.
        SUPABASE_DB_URL           = local.nightly_database_url
        BDL_RATE_LIMIT_TABLE      = aws_dynamodb_table.bdl_rate_limit.name
        BDL_RATE_LIMIT_BACKEND    = "dynamodb"
        BDL_RATE_LIMIT_WORKER     = "nightly-bdl-updater"
        PGS_NORMALIZED_STORAGE    = "1"
        STORAGE_RESERVATION_TABLE = aws_dynamodb_table.storage_admission.name
        # Last merge wins over any shared map. Unset NBA_RAW_PREFIX keeps the
        # acquisition key builder on its raw default, which is the IAM prefix.
        NBA_DATA_BUCKET           = var.nba_data_bucket_name
      }
    )
  }
}

# Conditional PutObject (If-None-Match) and HeadObject readback for recovery.
# HeadObject is authorized by s3:GetObject. No list, delete, or other prefix.
resource "aws_iam_role_policy" "nightly_bdl_recovery_archive" {
  count = var.nba_data_bucket_name != "" ? 1 : 0
  name  = "${var.lambda_function_name}-recovery-archive"
  role  = aws_iam_role.lambda_nightly_bdl_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "NightlyRecoveryAcquisitionArchive"
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:GetObject"
        ]
        Resource = [
          "arn:aws:s3:::${var.nba_data_bucket_name}/raw/source=balldontlie/league=nba/season=2026/entity=acq_games/*",
          "arn:aws:s3:::${var.nba_data_bucket_name}/raw/source=balldontlie/league=nba/season=2026/entity=acq_stats/*"
        ]
      }
    ]
  })
}

# GetItem + conditional UpdateItem on the one admission ledger. No Scan, Delete, or second table.
resource "aws_iam_role_policy" "nightly_bdl_storage_admission" {
  name = "${var.lambda_function_name}-storage-admission"
  role = aws_iam_role.lambda_nightly_bdl_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "NightlyReservationLedger"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:UpdateItem"
        ]
        Resource = aws_dynamodb_table.storage_admission.arn
      }
    ]
  })
}

# -----------------------------------------------------------------------------
# EventBridge schedule (optional; set enable_schedule = true to use)
# -----------------------------------------------------------------------------
resource "aws_cloudwatch_event_rule" "nightly_bdl_schedule" {
  count               = var.enable_schedule ? 1 : 0
  name                = "${var.lambda_function_name}-daily"
  description         = "Daily trigger for ${var.lambda_function_name} at 08:00 UTC"
  schedule_expression = var.schedule_cron
  state               = local.nightly_schedule_state
}

resource "aws_cloudwatch_event_target" "nightly_bdl" {
  count     = var.enable_schedule ? 1 : 0
  rule      = aws_cloudwatch_event_rule.nightly_bdl_schedule[0].name
  target_id = "nightly-bdl-updater"
  arn       = aws_lambda_function.nightly_bdl_updater.arn
}

resource "aws_lambda_permission" "allow_eventbridge" {
  count         = var.enable_schedule ? 1 : 0
  statement_id  = "allow-eventbridge-invoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.nightly_bdl_updater.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.nightly_bdl_schedule[0].arn
}

# -----------------------------------------------------------------------------
# Lambda: odds-pre-game-snapshot
# Package from the repo root, then plan. Do not use this folder's tsc build.
#   node scripts/ops/bundle-ingestion-lambda.mjs --lambda=odds-pre-game-snapshot
# Terraform zips .package/dist. source_code_hash is that zip. A console upload drifts.
# -----------------------------------------------------------------------------
data "archive_file" "odds_pre_game" {
  type        = "zip"
  source_dir  = "${path.module}/../lambda/odds-pre-game-snapshot/.package/dist"
  output_path = "${path.module}/odds-pre-game-snapshot.zip"
  excludes    = ["*.map", "*.zip"]
}

resource "aws_lambda_function" "odds_pre_game_snapshot" {
  filename         = data.archive_file.odds_pre_game.output_path
  function_name    = var.odds_lambda_function_name
  role             = aws_iam_role.lambda_odds_execution.arn
  handler          = "index.handler"
  runtime          = "nodejs22.x"
  timeout          = var.odds_lambda_timeout
  memory_size      = var.odds_lambda_memory_size
  source_code_hash = data.archive_file.odds_pre_game.output_base64sha256

  environment {
    variables = merge(
      local.ingestion_freeze_defaults,
      local.bdl_rate_limit_env,
      var.odds_lambda_env,
      {
        BDL_RATE_LIMIT_TABLE        = aws_dynamodb_table.bdl_rate_limit.name
        BDL_RATE_LIMIT_BACKEND      = "dynamodb"
        BDL_RATE_LIMIT_WORKER       = "odds-pre-game-snapshot"
        BDL_RATE_LIMIT_INTERVAL_MS  = tostring(var.odds_bdl_rate_limit_interval_ms)
        BDL_RATE_LIMIT_MAX_REQUESTS = tostring(var.odds_bdl_rate_limit_max_requests)
        BDL_RATE_LIMIT_BURST        = tostring(var.odds_bdl_rate_limit_burst)
        BDL_RATE_LIMIT_MAX_RETRIES  = tostring(var.odds_bdl_rate_limit_max_retries)
        STORAGE_RESERVATION_TABLE   = aws_dynamodb_table.storage_admission.name
      }
    )
  }
}

# GetItem + conditional UpdateItem on the one admission ledger. No Scan, Delete, or second table.
resource "aws_iam_role_policy" "odds_storage_admission" {
  name = "${var.odds_lambda_function_name}-storage-admission"
  role = aws_iam_role.lambda_odds_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "OddsReservationLedger"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:UpdateItem"
        ]
        Resource = aws_dynamodb_table.storage_admission.arn
      }
    ]
  })
}

# -----------------------------------------------------------------------------
# EventBridge schedule for odds (optional; set odds_enable_schedule = true to use)
# When odds_schedule_crons is non-empty, one rule per cron (e.g. every 30 min 10am-12pm ET).
# -----------------------------------------------------------------------------
locals {
  odds_crons = length(var.odds_schedule_crons) > 0 ? var.odds_schedule_crons : (var.odds_enable_schedule ? [var.odds_schedule_cron] : [])
}

resource "aws_cloudwatch_event_rule" "odds_schedule" {
  count               = length(local.odds_crons)
  name                = "${var.odds_lambda_function_name}-schedule-${count.index}"
  description         = "Odds snapshot run ${count.index + 1}/${length(local.odds_crons)} (e.g. 10am-12pm ET every 30 min)"
  schedule_expression = local.odds_crons[count.index]
  state               = local.odds_schedule_state
}

resource "aws_cloudwatch_event_target" "odds_pre_game" {
  count     = length(local.odds_crons)
  rule      = aws_cloudwatch_event_rule.odds_schedule[count.index].name
  target_id = "odds-pre-game-snapshot"
  arn       = aws_lambda_function.odds_pre_game_snapshot.arn
}

resource "aws_lambda_permission" "allow_eventbridge_odds" {
  count         = length(local.odds_crons)
  statement_id  = "allow-eventbridge-invoke-odds-${count.index}"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.odds_pre_game_snapshot.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.odds_schedule[count.index].arn
}

# Live 15-minute odds tick. Created outside Terraform. The invoke role and DLQ
# stay outside this module; the ARNs come from tfvars. Import runs at apply.
variable "odds_scheduler_15m_enabled" {
  description = "When true, manage the existing odds-pre-game-snapshot-15m schedule. State is ENABLED only when live_ingestion_enabled and odds_execution_enabled are both true."
  type        = bool
  default     = false
}

variable "odds_scheduler_15m_role_arn" {
  description = "IAM role ARN already used by the live odds Scheduler target. This module does not create that role."
  type        = string
  default     = ""
}

variable "odds_scheduler_15m_dlq_arn" {
  description = "SQS DLQ ARN already used by the live odds Scheduler target. Empty omits the dead-letter block."
  type        = string
  default     = ""
}

resource "aws_scheduler_schedule" "odds_15m" {
  count       = var.odds_scheduler_15m_enabled ? 1 : 0
  name        = "odds-pre-game-snapshot-15m"
  group_name  = "default"
  description = "Disabled odds pre-game snapshot tick. Gate 6D.5B. Do not enable."
  state       = local.odds_schedule_state

  flexible_time_window {
    mode = "OFF"
  }

  schedule_expression          = "cron(0/15 9-23,0 * * ? *)"
  schedule_expression_timezone = "America/New_York"

  target {
    arn      = aws_lambda_function.odds_pre_game_snapshot.arn
    role_arn = var.odds_scheduler_15m_role_arn
    input    = "{}"

    dynamic "dead_letter_config" {
      for_each = var.odds_scheduler_15m_dlq_arn == "" ? [] : [var.odds_scheduler_15m_dlq_arn]
      content {
        arn = dead_letter_config.value
      }
    }

    retry_policy {
      maximum_event_age_in_seconds = 900
      maximum_retry_attempts       = 0
    }
  }
}

import {
  for_each = var.odds_scheduler_15m_enabled ? toset(["default/odds-pre-game-snapshot-15m"]) : toset([])
  to       = aws_scheduler_schedule.odds_15m[0]
  id       = each.key
}

# -----------------------------------------------------------------------------
# Lambda: injuries-snapshot (run "npm install && npm run build" in lambda/injuries-snapshot first)
# -----------------------------------------------------------------------------
data "archive_file" "injuries_snapshot" {
  type        = "zip"
  source_dir  = "${path.module}/../lambda/injuries-snapshot/.package"
  output_path = "${path.module}/injuries-snapshot.zip"
  excludes    = ["*.zip", "*.map", "rollback", "rollback/**", "node_modules", "node_modules/**"]
}

resource "aws_lambda_function" "injuries_snapshot" {
  filename         = data.archive_file.injuries_snapshot.output_path
  function_name    = var.injuries_lambda_function_name
  role             = aws_iam_role.lambda_injuries_execution.arn
  handler          = "dist/index.handler"
  runtime          = "nodejs22.x"
  timeout          = var.injuries_lambda_timeout
  memory_size      = var.injuries_lambda_memory_size
  source_code_hash = filebase64sha256("${path.module}/../lambda/injuries-snapshot/.package/dist/index.js")

  environment {
    variables = merge(
      local.ingestion_freeze_defaults,
      local.bdl_rate_limit_env,
      var.injuries_lambda_env,
      {
        BDL_RATE_LIMIT_TABLE   = aws_dynamodb_table.bdl_rate_limit.name
        BDL_RATE_LIMIT_BACKEND = "dynamodb"
        BDL_RATE_LIMIT_WORKER  = "injuries-snapshot"
        # Last merge: injuries_lambda_env cannot make this Lambda live unless injuries_execution_enabled.
        LIVE_INGESTION_ENABLED = local.family_schedule_enabled.injuries ? "1" : "0"
        DATA_MODE              = local.family_schedule_enabled.injuries ? "live_api" : "replay"
        OFFSEASON_MODE         = local.family_schedule_enabled.injuries ? "0" : "1"
        CRON_DRY_RUN           = local.family_schedule_enabled.injuries ? "0" : "1"
      }
    )
  }
}

# Handled failures return a result and never retry. The next scheduled pull is the retry, so an
# uncaught error or timeout must not trigger extra provider pulls; stale events drop after an hour.
resource "aws_lambda_function_event_invoke_config" "injuries_snapshot" {
  function_name                = aws_lambda_function.injuries_snapshot.function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 3600
}

resource "aws_cloudwatch_event_rule" "injuries_schedule" {
  count               = var.injuries_enable_schedule ? 1 : 0
  name                = "${var.injuries_lambda_function_name}-schedule"
  description         = "Schedule for ${var.injuries_lambda_function_name} (e.g. 2-3x daily)"
  schedule_expression = var.injuries_schedule_cron
  state               = local.injuries_schedule_state
}

resource "aws_cloudwatch_event_target" "injuries_snapshot" {
  count     = var.injuries_enable_schedule ? 1 : 0
  rule      = aws_cloudwatch_event_rule.injuries_schedule[0].name
  target_id = "injuries-snapshot"
  arn       = aws_lambda_function.injuries_snapshot.arn
}

resource "aws_lambda_permission" "allow_eventbridge_injuries" {
  count         = var.injuries_enable_schedule ? 1 : 0
  statement_id  = "allow-eventbridge-invoke-injuries"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.injuries_snapshot.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.injuries_schedule[0].arn
}

# -----------------------------------------------------------------------------
# Lambda: player-props fanout ingestion
# - Controller Lambda: discovers games and enqueues one SQS message per game.
# - Worker Lambda: processes one game per message and performs bulk writes.
# -----------------------------------------------------------------------------
data "archive_file" "player_props" {
  type        = "zip"
  source_dir  = "${path.module}/../lambda/player-props-snapshot/.package/dist"
  output_path = "${path.module}/player-props-snapshot.zip"
  excludes    = ["*.map", "*.zip"]
}

resource "aws_sqs_queue" "player_props_dlq" {
  name = "nba-player-props-game-dlq"
  # Live queue is the 4-day SQS default. A 14-day increase was written in
  # config and never applied. Do not change it in a disabled package publish.
  message_retention_seconds = 345600
}

resource "aws_sqs_queue" "player_props_game_queue" {
  name                       = "nba-player-props-game-queue"
  visibility_timeout_seconds = max(180, var.player_props_lambda_timeout + 30)
  message_retention_seconds  = 86400
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.player_props_dlq.arn
    maxReceiveCount     = 4
  })
}

resource "aws_lambda_function" "player_props_worker" {
  filename                       = data.archive_file.player_props.output_path
  function_name                  = var.player_props_lambda_function_name
  role                           = aws_iam_role.lambda_player_props_execution.arn
  handler                        = "worker.handler"
  runtime                        = "nodejs22.x"
  timeout                        = var.player_props_lambda_timeout
  memory_size                    = var.player_props_lambda_memory_size
  reserved_concurrent_executions = var.player_props_apply_reserved_concurrency ? var.player_props_worker_reserved_concurrency : null
  source_code_hash               = local.player_props_bundle_hash

  environment {
    variables = merge(
      {
        STORE_PROP_RAW_JSON       = "false"
        PROP_RAW_JSON_SAMPLE_RATE = "0"
      },
      local.ingestion_freeze_defaults,
      local.bdl_rate_limit_env,
      var.player_props_lambda_env,
      {
        PLAYER_PROPS_QUEUE_URL = aws_sqs_queue.player_props_game_queue.id
        BDL_RATE_LIMIT_TABLE   = aws_dynamodb_table.bdl_rate_limit.name
        BDL_RATE_LIMIT_BACKEND = "dynamodb"
        BDL_RATE_LIMIT_WORKER  = "player-props-worker"
        # Props worker only. Overrides the shared limiter after merge.
        # Do not move these into local.bdl_rate_limit_env: that map is also applied to odds and nightly.
        BDL_RATE_LIMIT_INTERVAL_MS     = tostring(var.player_props_bdl_rate_limit_interval_ms)
        BDL_RATE_LIMIT_MAX_REQUESTS    = tostring(var.player_props_bdl_rate_limit_max_requests)
        BDL_RATE_LIMIT_BURST           = tostring(var.player_props_bdl_rate_limit_burst)
        BDL_RATE_LIMIT_MAX_RETRIES     = tostring(var.player_props_bdl_rate_limit_max_retries)
        PLAYER_PROP_S3_ARCHIVE_ENABLED = var.player_prop_s3_archive_enabled ? "true" : "false"
        NBA_DATA_BUCKET                = var.nba_data_bucket_name
        NBA_RAW_PREFIX                 = var.nba_raw_prefix
        STORAGE_RESERVATION_TABLE      = aws_dynamodb_table.storage_admission.name
      }
    )
  }
}

# GetItem + conditional UpdateItem on the one admission ledger. No Scan, Delete, or second table.
# The queue mapping stays disabled; this policy does not enable the worker.
resource "aws_iam_role_policy" "player_props_storage_admission" {
  name = "${var.player_props_lambda_function_name}-storage-admission"
  role = aws_iam_role.lambda_player_props_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "PropsReservationLedger"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:UpdateItem"
        ]
        Resource = aws_dynamodb_table.storage_admission.arn
      }
    ]
  })
}

resource "aws_lambda_event_source_mapping" "player_props_worker_queue" {
  event_source_arn                   = aws_sqs_queue.player_props_game_queue.arn
  function_name                      = aws_lambda_function.player_props_worker.arn
  batch_size                         = 1
  maximum_batching_window_in_seconds = 0
  enabled                            = contains(local.essential_ingestion_schedule_allowlist, "player_props") ? true : (local.ingestion_schedule_lock ? false : local.family_schedule_enabled.player_props)

  # Queue-native shaping: Lambda stops polling at this many in-flight workers instead of
  # starting one worker per game that then blocks on the shared BDL permit.
  scaling_config {
    maximum_concurrency = var.player_props_worker_max_concurrency
  }
}

resource "aws_lambda_function" "player_props_controller" {
  filename         = data.archive_file.player_props.output_path
  function_name    = var.player_props_controller_function_name
  role             = aws_iam_role.lambda_player_props_controller_execution.arn
  handler          = "controller.handler"
  runtime          = "nodejs22.x"
  timeout          = var.player_props_controller_timeout
  memory_size      = var.player_props_controller_memory_size
  source_code_hash = local.player_props_bundle_hash

  environment {
    variables = merge(
      {
        STORE_PROP_RAW_JSON       = "false"
        PROP_RAW_JSON_SAMPLE_RATE = "0"
      },
      local.ingestion_freeze_defaults,
      var.player_props_lambda_env,
      var.player_props_controller_env,
      {
        SUPABASE_DB_URL        = lookup(var.player_props_lambda_env, "SUPABASE_DB_URL", lookup(var.player_props_controller_env, "SUPABASE_DB_URL", ""))
        BALLDONTLIE_API_KEY    = lookup(var.player_props_lambda_env, "BALLDONTLIE_API_KEY", lookup(var.player_props_controller_env, "BALLDONTLIE_API_KEY", ""))
        PLAYER_PROPS_QUEUE_URL    = aws_sqs_queue.player_props_game_queue.id
        PREFERRED_VENDOR          = lookup(var.player_props_lambda_env, "PREFERRED_VENDOR", "draftkings")
        STORAGE_RESERVATION_TABLE = aws_dynamodb_table.storage_admission.name
      }
    )
  }
}

# Same ledger as the worker. GetItem and conditional UpdateItem only.
resource "aws_iam_role_policy" "player_props_controller_storage_admission" {
  name = "${var.player_props_controller_function_name}-storage-admission"
  role = aws_iam_role.lambda_player_props_controller_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "PropsControllerReservationLedger"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:UpdateItem"
        ]
        Resource = aws_dynamodb_table.storage_admission.arn
      }
    ]
  })
}

resource "aws_scheduler_schedule" "player_props_crons" {
  count       = var.player_props_enable_schedule ? length(var.player_props_schedule_crons) : 0
  name        = "nba-player-props-${count.index}"
  group_name  = "default"
  description = "Player props ingestion (BallDontLie) run ${count.index + 1}/${length(var.player_props_schedule_crons)}."
  state       = local.player_props_schedule_state

  flexible_time_window {
    mode = "OFF"
  }

  schedule_expression          = var.player_props_schedule_crons[count.index]
  schedule_expression_timezone = var.player_props_schedule_timezone

  target {
    arn      = aws_lambda_function.player_props_controller.arn
    role_arn = aws_iam_role.scheduler_player_props_invoke.arn
    input    = jsonencode({ universe = "broad" })
  }
}

# Near-tip polls. Created only when schedules exist; state stays DISABLED until
# player_props_execution_enabled is true. Does not enable provider calls.
resource "aws_scheduler_schedule" "player_props_near_tip" {
  count       = var.player_props_enable_schedule ? 1 : 0
  name        = "nba-player-props-near-tip"
  group_name  = "default"
  description = "Targeted player props for games tipping in [now+60m, now+75m). Disabled unless player_props execution is enabled."
  state       = local.player_props_schedule_state

  flexible_time_window {
    mode = "OFF"
  }

  # Every 15 minutes from 08:00 through 23:45 America/New_York.
  # Minute 0/15 and hours 8-23 include 23:45 and exclude 00:00.
  schedule_expression          = "cron(0/15 8-23 ? * * *)"
  schedule_expression_timezone = var.player_props_schedule_timezone

  target {
    arn      = aws_lambda_function.player_props_controller.arn
    role_arn = aws_iam_role.scheduler_player_props_invoke.arn
    input    = jsonencode({ universe = "near_tip" })
    retry_policy {
      maximum_retry_attempts = 0
    }
  }
}

# Closing pull: the last pre-tip snapshot used as the closing line for CLV.
# Every 5 minutes; each game is in exactly one poll window, so it is collected once at T-10.
# Same gate as near-tip: DISABLED unless player_props execution is enabled.
# Requires db/schemas/MIGRATION_player_prop_closing_universe.sql first (game_runs universe check).
resource "aws_scheduler_schedule" "player_props_closing" {
  count       = var.player_props_enable_schedule ? 1 : 0
  name        = "nba-player-props-closing"
  group_name  = "default"
  description = "Closing player props for games tipping in [now+10m, now+15m). Disabled unless player_props execution is enabled."
  state       = local.player_props_schedule_state

  flexible_time_window {
    mode = "OFF"
  }

  # Every 5 minutes from 08:00 through 23:55 America/New_York (tips up to 00:10).
  schedule_expression          = "cron(0/5 8-23 ? * * *)"
  schedule_expression_timezone = var.player_props_schedule_timezone

  target {
    arn      = aws_lambda_function.player_props_controller.arn
    role_arn = aws_iam_role.scheduler_player_props_invoke.arn
    input    = jsonencode({ universe = "closing" })
    retry_policy {
      maximum_retry_attempts = 0
    }
  }
}

resource "aws_scheduler_schedule" "player_props_rate" {
  count       = var.player_props_enable_schedule && length(var.player_props_schedule_crons) == 0 ? 1 : 0
  name        = "nba-player-props-schedule"
  group_name  = "default"
  description = "Every 30 min player props ingestion (BallDontLie)."
  state       = local.player_props_schedule_state

  flexible_time_window {
    mode = "OFF"
  }

  schedule_expression          = var.player_props_schedule_expression
  schedule_expression_timezone = var.player_props_schedule_timezone

  target {
    arn      = aws_lambda_function.player_props_controller.arn
    role_arn = aws_iam_role.scheduler_player_props_invoke.arn
    input    = jsonencode({ universe = "broad" })
  }
}

resource "aws_lambda_permission" "allow_scheduler_player_props" {
  count         = var.player_props_enable_schedule ? 1 : 0
  statement_id  = "allow-eventbridge-scheduler-invoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.player_props_controller.function_name
  principal     = "scheduler.amazonaws.com"
}

# -----------------------------------------------------------------------------
# Lambda: boxscore-scraper (run "npm install && npm run build" in lambda/boxscore-scraper first)
# -----------------------------------------------------------------------------
data "archive_file" "boxscore_scraper" {
  type        = "zip"
  source_dir  = "${path.module}/../lambda/boxscore-scraper/.package"
  output_path = "${path.module}/boxscore-scraper.zip"
  excludes    = ["*.zip", "*.map", "rollback", "rollback/**", "node_modules", "node_modules/**"]
}

resource "aws_lambda_function" "boxscore_scraper" {
  filename         = data.archive_file.boxscore_scraper.output_path
  function_name    = var.boxscore_lambda_function_name
  role             = aws_iam_role.lambda_boxscore_execution.arn
  handler          = "dist/index.handler"
  runtime          = "nodejs22.x"
  timeout          = var.boxscore_lambda_timeout
  memory_size      = var.boxscore_lambda_memory_size
  source_code_hash = filebase64sha256("${path.module}/../lambda/boxscore-scraper/.package/dist/index.js")

  environment {
    variables = merge(local.ingestion_freeze_defaults, var.boxscore_lambda_env)
  }
}

resource "aws_cloudwatch_event_rule" "boxscore_schedule" {
  count               = var.boxscore_enable_schedule ? 1 : 0
  name                = "${var.boxscore_lambda_function_name}-daily"
  description         = "Daily trigger for ${var.boxscore_lambda_function_name} at 08:00 UTC (03:00 ET)"
  schedule_expression = var.boxscore_schedule_cron
  state               = local.boxscore_schedule_state
}

resource "aws_cloudwatch_event_target" "boxscore_scraper" {
  count     = var.boxscore_enable_schedule ? 1 : 0
  rule      = aws_cloudwatch_event_rule.boxscore_schedule[0].name
  target_id = "boxscore-scraper"
  arn       = aws_lambda_function.boxscore_scraper.arn
}

resource "aws_lambda_permission" "allow_eventbridge_boxscore" {
  count         = var.boxscore_enable_schedule ? 1 : 0
  statement_id  = "allow-eventbridge-invoke-boxscore"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.boxscore_scraper.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.boxscore_schedule[0].arn
}
