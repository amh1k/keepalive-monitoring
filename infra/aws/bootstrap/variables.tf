variable "github_repo" {
  description = "owner/name of the repository whose production environment may deploy."
  type        = string
  default     = "amh1k/keepalive-monitoring"
}

variable "budget_email" {
  description = "Where the $1 budget alerts go."
  type        = string
}
