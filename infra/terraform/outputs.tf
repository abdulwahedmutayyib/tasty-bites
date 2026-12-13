output "cluster_name" {
  description = "Amazon EKS cluster name."
  value       = aws_eks_cluster.main.name
}

output "cluster_endpoint" {
  description = "Kubernetes API endpoint; private-only unless explicitly enabled with approved CIDRs."
  value       = aws_eks_cluster.main.endpoint
}

output "cluster_certificate_authority_data" {
  description = "Base64-encoded EKS certificate authority data for kubeconfig generation."
  value       = aws_eks_cluster.main.certificate_authority[0].data
  sensitive   = true
}

output "vpc_id" {
  description = "VPC identifier."
  value       = aws_vpc.main.id
}

output "public_subnet_ids" {
  description = "Public subnet IDs for internet-facing load balancers and NAT gateways."
  value       = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  description = "Private subnet IDs for EKS control plane ENIs and managed worker nodes."
  value       = aws_subnet.private[*].id
}

output "eks_node_security_group_id" {
  description = "Security group attached to managed EKS workers."
  value       = aws_security_group.eks_nodes.id
}

output "eks_secrets_kms_key_arn" {
  description = "Customer-managed KMS key for EKS Kubernetes Secret encryption."
  value       = aws_kms_key.eks_secrets.arn
}

output "node_ebs_kms_key_arn" {
  description = "Customer-managed KMS key for encrypted EKS worker root volumes."
  value       = aws_kms_key.node_ebs.arn
}
