# Noncurrent versions of current-board pointers only (R6C.2A / M3).
#
# The data bucket is not an aws_s3_bucket in this stack. This resource attaches
# a lifecycle configuration to the existing bucket name. It does not create a
# bucket and does not change versioning, encryption, or IAM.
#
# S3 lifecycle filters by prefix, tag, and size. It does not filter by suffix.
# The prefix below is exclusive: publication writes only
# game_id=<digits>/pointer.json there, and a prefix listing found no other keys.
# Snapshots, acquisition archives, historical props, injury archives, cold
# ledgers, and backups live under other prefixes and are not selected.
#
# Storage contract: this prefix is only for current-board pointer.json objects.
# The action expires noncurrent versions after seven noncurrent days. S3 rounds
# that age to whole days and expires asynchronously, so a version is not deleted
# at an exact timestamp. It does not expire the current pointer, and it does not
# add a storage-class transition or a delete-marker rule.
#
# A second rule aborts incomplete multipart uploads after seven days. That
# affects only unfinished multipart sessions; completed objects are untouched.
#
# Applying this resource replaces any lifecycle configuration added outside
# Terraform. Re-read GetBucketLifecycleConfiguration immediately before apply.
# Do not apply until that replacement is reviewed.

locals {
  current_board_pointer_prefix = "current/source=balldontlie/league=nba/entity=player_prop_current/"
}

resource "aws_s3_bucket_lifecycle_configuration" "current_board_pointer_versions" {
  count  = var.nba_data_bucket_name != "" ? 1 : 0
  bucket = var.nba_data_bucket_name

  rule {
    id     = "current-board-pointer-noncurrent-versions"
    status = "Enabled"

    filter {
      prefix = local.current_board_pointer_prefix
    }

    noncurrent_version_expiration {
      noncurrent_days = 7
    }
  }

  rule {
    id     = "abort-incomplete-multipart-uploads"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}
