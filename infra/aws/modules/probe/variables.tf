variable "region_code" {
  description = "Short region code the probe reports: fra, iad or sin."
  type        = string
}

variable "probe_zip" {
  description = "Path to the zip that holds the arm64 `bootstrap` binary (infra/aws/build-probe.sh)."
  type        = string
}

variable "secret" {
  description = "HMAC secret shared with the scheduler (KA_PROBE_SECRET)."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.secret) >= 32
    error_message = "The probe secret must be at least 32 bytes."
  }
}

variable "execution_role_arn" {
  description = "ARN of the Lambda execution role (bootstrap: keepalive-probe-exec)."
  type        = string
}

variable "bot_url" {
  description = "Page that explains the bot, sent in the User-Agent (KA_BOT_URL)."
  type        = string
}

variable "canaries" {
  description = "URLs the probe checks to tell its own network trouble from a target's (KA_PROBE_CANARIES)."
  type        = list(string)
  default     = ["https://www.google.com/generate_204", "https://www.cloudflare.com/cdn-cgi/trace"]
}

variable "memory_mb" {
  type    = number
  default = 128
}

variable "timeout_s" {
  type    = number
  default = 40
}

variable "reserved_concurrency" {
  description = "Reserved concurrent executions; -1 deploys an unreserved function (D46)."
  type        = number
  default     = 5
}

variable "log_retention_days" {
  type    = number
  default = 3
}
