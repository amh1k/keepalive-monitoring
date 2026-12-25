variable "probe_zip" {
  description = "Path to dist/probe.zip from infra/aws/build-probe.sh."
  type        = string
}

variable "probe_secrets" {
  description = "Per-region HMAC secrets, keyed fra, iad and sin (D37)."
  type        = map(string)
  sensitive   = true

  validation {
    condition     = toset(keys(var.probe_secrets)) == toset(["fra", "iad", "sin"])
    error_message = "probe_secrets must have exactly the keys fra, iad and sin."
  }
}

variable "bot_url" {
  type = string
}

variable "reserved_concurrency" {
  description = "Reserved concurrency per region; -1 = unreserved (D46)."
  type        = number
  default     = 5
}
