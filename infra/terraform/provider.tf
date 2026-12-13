terraform {
  required_version = ">= 1.12.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75.0"
    }
  }

  # Partial S3 backend: provide bucket, region and kms_key_id from the local
  # backend.hcl file. State locking uses S3 lockfiles (Terraform >= 1.10).
  backend "s3" {
    key          = "tasty-bites/terraform.tfstate"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = merge(var.tags, {
      Project     = var.project_name
      Environment = var.environment
      ManagedBy   = "Terraform"
    })
  }
}

data "aws_caller_identity" "current" {}
