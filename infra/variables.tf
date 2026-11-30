# -----------------------------------------------------------------------------
# Region & general
# -----------------------------------------------------------------------------
variable "aws_region" {
  description = "AWS region for all resources."
  type        = string
  default     = "us-east-1"
}

# -----------------------------------------------------------------------------
# Lambda: nightly-bdl-updater
# -----------------------------------------------------------------------------
variable "lambda_function_name" {
  description = "Name of the Lambda function (nightly-bdl-updater)."
  type        = string
  default     = "nightly-bdl-updater"
}

variable "lambda_timeout" {
  description = "Lambda timeout in seconds."
  type        = number
  default     = 300
}

variable "lambda_memory_size" {
  description = "Lambda memory size in MB."
  type        = number
  default     = 512
}

variable "lambda_env" {
  description = "Environment variables for the Lambda. Set SUPABASE_DB_URL and BALLDONTLIE_API_KEY via tfvars or TF_VAR_lambda_env (do not commit real values)."
  type        = map(string)
  default     = {}
  sensitive   = true
}

# -----------------------------------------------------------------------------
# Master ingestion schedule switch (Step 13C.1)
# Per-family enable_* flags / cron lists may still CREATE schedule resources.
# This flag selects family Lambda mode values. It does not choose schedule state.
# essential_ingestion_schedule_allowlist enables only nightly, scoreboard, and
# game-status. ingestion_schedule_lock keeps every other ingestion schedule and
# every queue mapping DISABLED. A tfvars flag cannot add a schedule name.
# -----------------------------------------------------------------------------
variable "live_ingestion_enabled" {
  description = "Selects family Lambda mode values. It does not enable schedules. The essential allowlist keeps nightly, scoreboard, and game-status ENABLED. Every other ingestion schedule and every queue mapping stays DISABLED while ingestion_schedule_lock is true. Not a resource-creation flag."
  type        = bool
  default     = false
}

# Family execution (activation). Independent of resource creation.
# effective_family_execution = live_ingestion_enabled && family_execution_enabled
variable "nightly_execution_enabled" {
  description = "Selects nightly Lambda mode when live_ingestion_enabled is true. The nightly schedule stays ENABLED through the essential allowlist, not through this flag. Default false so a global thaw cannot change nightly mode alone."
  type        = bool
  default     = false
}

variable "odds_execution_enabled" {
  description = "Selects odds Lambda mode when live_ingestion_enabled is true. Odds schedules stay DISABLED because odds is not on the essential allowlist. This flag cannot enable them while the lock is true."
  type        = bool
  default     = false
}

variable "injuries_execution_enabled" {
  description = "Selects injuries Lambda mode when live_ingestion_enabled is true. The injuries schedule stays DISABLED because injuries is not on the essential allowlist. This flag cannot enable it while the lock is true."
  type        = bool
  default     = false
}

variable "player_props_execution_enabled" {
  description = "Selects props Lambda mode when live_ingestion_enabled is true. Props schedules and the worker queue mapping stay DISABLED because props is not on the essential allowlist. This flag cannot enable them while the lock is true. Messages already on the queue are preserved while the mapping is disabled."
  type        = bool
  default     = false
}

variable "boxscore_execution_enabled" {
  description = "Selects boxscore Lambda mode when live_ingestion_enabled is true. The boxscore schedule stays DISABLED because boxscore is not on the essential allowlist. This flag cannot enable it while the lock is true."
  type        = bool
  default     = false
}

variable "game_status_sync_create" {
  description = "When true, create status-sync Lambda, IAM, and Errors alarm. Does not enable execution. Default false keeps CODE_ONLY families out of a baseline plan."
  type        = bool
  default     = false
}

variable "game_status_sync_execution_enabled" {
  description = "Selects game-status Lambda mode when live_ingestion_enabled is true. The game-status schedule stays ENABLED through the essential allowlist, not through this flag."
  type        = bool
  default     = false
}

variable "scoreboard_create" {
  description = "When true, create the display-only scoreboard Lambda, IAM, and alarms. Does not enable execution. Default false keeps it out of a baseline plan."
  type        = bool
  default     = false
}

variable "scoreboard_execution_enabled" {
  description = "Selects scoreboard Lambda mode when live_ingestion_enabled is true, including the preseason collection env. The scoreboard schedule stays ENABLED through the essential allowlist, not through this flag. Regular season, play-in and playoffs stay off in Terraform and are refused in code."
  type        = bool
  default     = false
}

variable "postgame_create" {
  description = "When true, create postgame SQS, DLQ, worker, IAM, ESM, and DLQ alarm. Default false keeps parked postgame out of a baseline plan."
  type        = bool
  default     = false
}

variable "postgame_execution_enabled" {
  description = "Selects postgame Lambda mode when live_ingestion_enabled and postgame_create are true. The postgame queue mapping stays DISABLED while the lock is true. This flag cannot enable it. Does not purge the queue."
  type        = bool
  default     = false
}

variable "shadow_create" {
  description = "When true, create shadow Lambdas, IAM, and Errors alarms. Does not enable execution. Default false."
  type        = bool
  default     = false
}

variable "shadow_execution_enabled" {
  description = "Selects shadow Lambda mode when live_ingestion_enabled is true. The shadow schedule stays DISABLED because shadow is not on the essential allowlist. This flag cannot enable it while the lock is true."
  type        = bool
  default     = false
}

# -----------------------------------------------------------------------------
# EventBridge schedule (optional)
# -----------------------------------------------------------------------------
variable "enable_schedule" {
  description = "Set to true to create an EventBridge rule that invokes the Lambda on a schedule."
  type        = bool
  default     = false
}

variable "schedule_cron" {
  description = "Cron expression for the schedule (UTC). Example: cron(0 8 * * ? *) = daily at 08:00 UTC."
  type        = string
  default     = "cron(0 8 * * ? *)"
}

# -----------------------------------------------------------------------------
# Lambda: odds-pre-game-snapshot
# -----------------------------------------------------------------------------
variable "odds_lambda_function_name" {
  description = "Name of the odds pre-game snapshot Lambda function."
  type        = string
  default     = "odds-pre-game-snapshot"
}

variable "odds_lambda_timeout" {
  description = "Odds Lambda timeout in seconds."
  type        = number
  default     = 300
}

variable "odds_lambda_memory_size" {
  description = "Odds Lambda memory size in MB."
  type        = number
  default     = 512
}

variable "odds_lambda_env" {
  description = "Environment variables for the odds Lambda (SUPABASE_DB_URL, BALLDONTLIE_API_KEY, optional PREFERRED_VENDOR). Do not commit real values."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "odds_enable_schedule" {
  description = "Set to true to create EventBridge rule(s) for the odds Lambda."
  type        = bool
  default     = false
}

variable "odds_schedule_cron" {
  description = "Single cron expression (UTC). Used when odds_schedule_crons is empty. Example: cron(0 14 * * ? *) = 09:00 ET."
  type        = string
  default     = "cron(0 14 * * ? *)"
}

variable "odds_schedule_crons" {
  description = "List of cron expressions (UTC) for multiple runs, e.g. every 30 min 10am-12pm ET. When non-empty, this is used instead of odds_schedule_cron. Example: [\"cron(0 15 * * ? *)\", \"cron(30 15 * * ? *)\", \"cron(0 16 * * ? *)\", \"cron(30 16 * * ? *)\", \"cron(0 17 * * ? *)\"]."
  type        = list(string)
  default     = []
}

# -----------------------------------------------------------------------------
# Lambda: injuries-snapshot
# -----------------------------------------------------------------------------
variable "injuries_lambda_function_name" {
  description = "Name of the injuries snapshot Lambda function."
  type        = string
  default     = "injuries-snapshot"
}

variable "injuries_lambda_timeout" {
  description = "Injuries Lambda timeout in seconds."
  type        = number
  default     = 120
}

variable "injuries_lambda_memory_size" {
  description = "Injuries Lambda memory size in MB."
  type        = number
  default     = 256
}

variable "injuries_lambda_env" {
  description = "Environment variables for the injuries Lambda (SUPABASE_DB_URL, BALLDONTLIE_API_KEY). Do not commit real values."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "injuries_enable_schedule" {
  description = "Set to true to create an EventBridge rule for the injuries Lambda."
  type        = bool
  default     = false
}

variable "injuries_schedule_cron" {
  description = "Cron expression for injuries Lambda (UTC). Example: cron(0 13,18,22 * * ? *) = 2-3x daily."
  type        = string
  default     = "cron(0 13,18,22 * * ? *)"
}

# -----------------------------------------------------------------------------
# Lambda: player-props ingestion (nba-player-props-ingestion-lambda)
# EventBridge Scheduler: nba-player-props-schedule (every 30 min; flexible time window OFF).
# Optional: add a second schedule later for pregame-only (e.g. every 15 min before tip).
# -----------------------------------------------------------------------------
variable "player_props_lambda_function_name" {
  description = "Name of the player props ingestion Lambda function."
  type        = string
  default     = "nba-player-props-ingestion-lambda"
}

variable "player_props_lambda_timeout" {
  description = "Player props worker Lambda timeout in seconds."
  type        = number
  default     = 600
}

variable "player_props_lambda_memory_size" {
  description = "Player props worker Lambda memory size in MB."
  type        = number
  default     = 512
}

variable "player_props_lambda_env" {
  description = "Environment variables for the player props worker Lambda (BALLDONTLIE_API_KEY, SUPABASE_DB_URL). Optional: STORE_PROP_RAW_JSON and PROP_RAW_JSON_SAMPLE_RATE (defaults set in lambda.tf). Optional PROPS_PUBLICATION_MODE: unset or postgres keeps current-table publication; production tfvars sets s3_current_board. This map is also merged into the controller, which does not read that key. Setting it does not enable a schedule or the queue. Do not commit real values."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "player_props_controller_function_name" {
  description = "Name of the player props controller Lambda function."
  type        = string
  default     = "nba-player-props-controller-lambda"
}

variable "player_props_controller_timeout" {
  description = "Player props controller Lambda timeout in seconds."
  type        = number
  default     = 120
}

variable "player_props_controller_memory_size" {
  description = "Player props controller Lambda memory size in MB."
  type        = number
  default     = 256
}

variable "player_props_controller_env" {
  description = "Environment variables for the player props controller Lambda (SUPABASE_DB_URL). Do not commit real values."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "player_props_worker_reserved_concurrency" {
  description = "Desired reserved concurrency for player props worker Lambda. Not applied until player_props_apply_reserved_concurrency is true (requires Lambda account quota headroom)."
  type        = number
  default     = 4
}

variable "player_props_worker_max_concurrency" {
  description = "SQS event-source maximum concurrency for the props worker. Messages beyond this wait in the queue without consuming receive counts. 2 is the AWS minimum. Provider throughput is capped by the shared BDL token bucket regardless of this value."
  type        = number
  default     = 2

  validation {
    condition     = var.player_props_worker_max_concurrency >= 2 && var.player_props_worker_max_concurrency <= 4
    error_message = "player_props_worker_max_concurrency must be 2-4 (AWS minimum is 2; more workers only add limiter contention)."
  }
}

variable "player_props_apply_reserved_concurrency" {
  description = "When false, Terraform does not set reserved concurrency (AWS remains unreserved). Set true only after the account ConcurrentExecutions quota can hold this reservation plus the unreserved floor of 10."
  type        = bool
  default     = false
}

variable "player_props_enable_schedule" {
  description = "Set to true to create EventBridge Scheduler schedule for the player props Lambda (e.g. every 30 min)."
  type        = bool
  default     = false
}

variable "player_props_schedule_timezone" {
  description = "Timezone for EventBridge Scheduler cron expressions for player props (e.g. America/New_York)."
  type        = string
  default     = "America/New_York"
}

variable "player_props_schedule_expression" {
  description = "Schedule expression for EventBridge Scheduler when player_props_schedule_crons is empty. Use rate(30 minutes) for every 30 min. Flexible time window is disabled."
  type        = string
  default     = "rate(30 minutes)"
}

variable "player_props_schedule_crons" {
  description = "Optional list of cron expressions for player props. Interpreted using player_props_schedule_timezone. When non-empty, this is used instead of player_props_schedule_expression (one schedule per cron). Example for every 15 minutes from 12:00-23:59 ET: [\"cron(0/15 12-23 ? * * *)\"]."
  type        = list(string)
  default     = []
}

variable "nba_data_bucket_name" {
  description = "Existing NBA archive bucket name (not created by this stack). Empty string skips player-props worker S3 IAM."
  type        = string
  default     = ""
}

variable "nba_raw_prefix" {
  description = "S3 key prefix for raw archives (no trailing slash)."
  type        = string
  default     = "raw"
}

variable "player_prop_s3_archive_enabled" {
  description = "Worker writes append-only player-prop snapshot objects. Default false until staged rollout. Does not enable schedulers."
  type        = bool
  default     = false
}

# -----------------------------------------------------------------------------
# Lambda: boxscore-scraper (Basketball-Reference HTML; not BallDontLie)
# -----------------------------------------------------------------------------
variable "boxscore_lambda_function_name" {
  description = "Name of the boxscore scraper Lambda function."
  type        = string
  default     = "boxscore-scraper"
}

variable "boxscore_lambda_timeout" {
  description = "Boxscore Lambda timeout in seconds. Default 900 allows ~50 games with 4s scrape delay."
  type        = number
  default     = 900
}

variable "boxscore_lambda_memory_size" {
  description = "Boxscore Lambda memory size in MB."
  type        = number
  default     = 1024
}

variable "boxscore_lambda_env" {
  description = "Environment variables for the boxscore Lambda (SUPABASE_DB_URL). Optional: BBREF_SCRAPE_DELAY_MS, MAX_GAMES_PER_RUN. Do not commit real values."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "boxscore_enable_schedule" {
  description = "Set to true to create an EventBridge rule for the boxscore Lambda (03:00 ET / 08:00 UTC)."
  type        = bool
  default     = false
}

variable "boxscore_schedule_cron" {
  description = "Cron expression for boxscore Lambda (UTC). Default cron(0 8 * * ? *) = 03:00 ET."
  type        = string
  default     = "cron(0 8 * * ? *)"
}
