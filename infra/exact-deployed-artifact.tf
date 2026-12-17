# Opt-in package pin for a configuration-only deployment.
# The default remains the source archive, so a real code release still changes source_code_hash.
# Both branches are evaluated, so the placeholder file must exist even when the flag is false.

variable "use_exact_deployed_artifacts" {
  description = "When true, Lambda filename and source_code_hash come from the preserved deployed zip bytes. Default false."
  type        = bool
  default     = false
}

variable "exact_deployed_artifact_paths" {
  description = "Function name to the exact deployed zip. Unused paths fall back to the placeholder."
  type        = map(string)
  default     = {}
}

# Injuries and boxscore state store the index.js hash, not the deployed zip hash.
# A configuration apply must keep that state value so Terraform does not treat the
# package as new code. The filename still points at the downloaded zip bytes.
variable "exact_preserved_source_code_hashes" {
  description = "Terraform source_code_hash already in state for functions whose state hash is not the zip hash."
  type        = map(string)
  default     = {}
}

locals {
  exact_artifact_placeholder = "${path.module}/exact-deployed-artifact-placeholder.bin"
  exact_deployed_artifact = {
    game_status    = lookup(var.exact_deployed_artifact_paths, "game-status-sync", local.exact_artifact_placeholder)
    scoreboard     = lookup(var.exact_deployed_artifact_paths, "scoreboard-collector", local.exact_artifact_placeholder)
    nightly        = lookup(var.exact_deployed_artifact_paths, "nightly-bdl-updater", local.exact_artifact_placeholder)
    odds           = lookup(var.exact_deployed_artifact_paths, "odds-pre-game-snapshot", local.exact_artifact_placeholder)
    injuries       = lookup(var.exact_deployed_artifact_paths, "injuries-snapshot", local.exact_artifact_placeholder)
    props_worker   = lookup(var.exact_deployed_artifact_paths, "nba-player-props-ingestion-lambda", local.exact_artifact_placeholder)
    props_controller = lookup(var.exact_deployed_artifact_paths, "nba-player-props-controller-lambda", local.exact_artifact_placeholder)
    boxscore       = lookup(var.exact_deployed_artifact_paths, "boxscore-scraper", local.exact_artifact_placeholder)
  }
}
