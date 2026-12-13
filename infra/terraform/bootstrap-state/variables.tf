variable "aws_region" {
  description = "Region for the encrypted Terraform state bucket."
  type        = string
  default     = "us-east-1"
}

variable "project_name" {
  description = "Short lowercase state resource prefix."
  type        = string
  default     = "tasty-bites"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.project_name))
    error_message = "project_name must be a 3-31 character lowercase name beginning with a letter."
  }
}
