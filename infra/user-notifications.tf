# AWS User Notifications is not used for alerts. It sent a second email, to the same inbox, for alarms
# that already email through the ingestion SNS topic (alerts.tf), and needed its own list of names.
# Only the hub and the verified contact stay, so turning it back on needs no new verification email.
# Removed configuration is in git history (user-notifications-rollout.tf, user-notifications-pilot.tf).

resource "aws_notifications_notification_hub" "court_context" {
  notification_hub_region = "us-east-1"

  lifecycle {
    precondition {
      condition     = var.aws_region == "us-east-1"
      error_message = "The notification hub is approved only in us-east-1."
    }
  }
}

resource "aws_notificationscontacts_email_contact" "pilot" {
  name          = "karltiama"
  email_address = var.ingestion_alert_email
}
