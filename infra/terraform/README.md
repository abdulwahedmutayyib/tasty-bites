# AWS VPC and EKS

This configuration creates a VPC with public and private subnets, NAT egress, security groups, a private-by-default EKS control plane, a managed worker group, KMS keys, and EKS add-ons. No cloud resources are created by generating these files.

## State bootstrap and initialization

The S3 backend bucket must exist before Terraform initializes the main configuration. Bootstrap it first using the separate local-state configuration:

```sh
cd infra/terraform/bootstrap-state
terraform init
terraform apply
```

Protect the resulting local bootstrap state. It contains state for the S3 bucket and KMS key. Copy the output values into `infra/terraform/backend.hcl.example`, save the completed file as `infra/terraform/backend.hcl`, then initialize the main stack:

```sh
cd ../
terraform init -backend-config=backend.hcl
terraform fmt -check -recursive
terraform validate
```

The main S3 backend uses SSE-KMS, versioned state (configured by bootstrap), and native S3 lockfiles. Its access role needs S3 object read/write/delete on the state and `.tflock` objects plus KMS encrypt/decrypt/data-key permissions. Configure AWS credentials with an IAM role or SSO profile; credentials are not stored in Terraform files.

## Network and access defaults

The EKS API endpoint is private by default. Worker nodes have no public IP addresses and use private subnets. Public SSH and public API CIDR lists default to empty; `0.0.0.0/0` is rejected for either management CIDR variable. If public API access is enabled, provide a narrow `kubernetes_api_allowed_cidrs` list. SSH ingress is only created for explicitly listed `ssh_allowed_cidrs` and is intended for a routed/VPN management path.

The default single NAT gateway reduces development cost. Set `nat_gateway_count` to the number of availability zones for production availability. NAT gateways, EKS, and EC2 incur AWS charges. Review `terraform plan` before applying and provide AZs/CIDRs appropriate for the target account and region.
