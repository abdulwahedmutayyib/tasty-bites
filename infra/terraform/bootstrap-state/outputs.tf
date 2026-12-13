output "state_bucket_name" {
  description = "Use as the bucket value in infra/terraform/backend.hcl."
  value       = aws_s3_bucket.state.bucket
}

output "state_kms_key_arn" {
  description = "Use as kms_key_id in infra/terraform/backend.hcl."
  value       = aws_kms_key.state.arn
}

output "state_bucket_region" {
  description = "AWS region of the encrypted state bucket."
  value       = var.aws_region
}
