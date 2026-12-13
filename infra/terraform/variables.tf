variable "aws_region" {
  description = "AWS region for the VPC and EKS cluster."
  type        = string
  default     = "us-east-1"
}

variable "project_name" {
  description = "Lowercase project identifier used in resource names."
  type        = string
  default     = "tasty-bites"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.project_name))
    error_message = "project_name must be a 3-31 character lowercase name beginning with a letter."
  }
}

variable "environment" {
  description = "Environment label used in resource names and tags."
  type        = string
  default     = "dev"
  validation {
    condition     = contains(["dev", "staging", "production"], var.environment)
    error_message = "environment must be dev, staging, or production."
  }
}

variable "vpc_cidr" {
  description = "CIDR range for the VPC."
  type        = string
  default     = "10.40.0.0/16"
  validation {
    condition     = can(cidrhost(var.vpc_cidr, 0))
    error_message = "vpc_cidr must be a valid IPv4 CIDR."
  }
}

variable "availability_zones" {
  description = "At least two AZs in aws_region, ordered to match the subnet CIDR lists."
  type        = list(string)
  default     = ["us-east-1a", "us-east-1b"]
  validation {
    condition     = length(var.availability_zones) >= 2 && length(distinct(var.availability_zones)) == length(var.availability_zones)
    error_message = "availability_zones must contain at least two unique AZ names."
  }
}

variable "public_subnet_cidrs" {
  description = "One public subnet CIDR per availability zone, used by public load balancers and NAT gateways."
  type        = list(string)
  default     = ["10.40.0.0/20", "10.40.16.0/20"]
  validation {
    condition     = length(var.public_subnet_cidrs) == length(var.availability_zones) && alltrue([for cidr in var.public_subnet_cidrs : can(cidrhost(cidr, 0))])
    error_message = "public_subnet_cidrs must contain one valid CIDR per availability zone."
  }
}

variable "private_subnet_cidrs" {
  description = "One private subnet CIDR per availability zone for EKS control plane and worker nodes."
  type        = list(string)
  default     = ["10.40.32.0/20", "10.40.48.0/20"]
  validation {
    condition     = length(var.private_subnet_cidrs) == length(var.availability_zones) && alltrue([for cidr in var.private_subnet_cidrs : can(cidrhost(cidr, 0))])
    error_message = "private_subnet_cidrs must contain one valid CIDR per availability zone."
  }
}

variable "nat_gateway_count" {
  description = "NAT gateway count. One is cheaper for development; use one per AZ for production resilience."
  type        = number
  default     = 1
  validation {
    condition     = var.nat_gateway_count >= 1 && floor(var.nat_gateway_count) == var.nat_gateway_count && var.nat_gateway_count <= length(var.availability_zones)
    error_message = "nat_gateway_count must be a positive integer no greater than the availability zone count."
  }
}

variable "kubernetes_version" {
  description = "Amazon EKS Kubernetes minor version. Update to a currently supported version before upgrades."
  type        = string
  default     = "1.37"
  validation {
    condition     = can(regex("^1\\.[0-9]{2}$", var.kubernetes_version))
    error_message = "kubernetes_version must be a Kubernetes minor version such as 1.37."
  }
}

variable "cluster_endpoint_public_access" {
  description = "Enable the public EKS API endpoint. The default is private-only access from the VPC."
  type        = bool
  default     = false
}

variable "kubernetes_api_allowed_cidrs" {
  description = "Narrow trusted IPv4 CIDRs allowed to reach the public EKS API endpoint when enabled."
  type        = list(string)
  default     = []
  validation {
    condition = alltrue([
      for cidr in var.kubernetes_api_allowed_cidrs : can(cidrhost(cidr, 0)) && cidr != "0.0.0.0/0"
    ])
    error_message = "Kubernetes API CIDRs must be valid IPv4 CIDRs and must not include 0.0.0.0/0."
  }
}

variable "ssh_allowed_cidrs" {
  description = "Optional trusted IPv4 CIDRs allowed to SSH to private worker nodes over routed/VPN access. Empty disables SSH ingress."
  type        = list(string)
  default     = []
  validation {
    condition = alltrue([
      for cidr in var.ssh_allowed_cidrs : can(cidrhost(cidr, 0)) && cidr != "0.0.0.0/0"
    ])
    error_message = "SSH CIDRs must be valid IPv4 CIDRs and must not include 0.0.0.0/0."
  }
}

variable "node_instance_types" {
  description = "EC2 instance types for the EKS managed node group."
  type        = list(string)
  default     = ["t3.medium"]
}

variable "node_min_size" {
  description = "Minimum EKS worker count."
  type        = number
  default     = 2
  validation {
    condition     = var.node_min_size >= 1 && floor(var.node_min_size) == var.node_min_size
    error_message = "node_min_size must be a positive integer."
  }
}

variable "node_desired_size" {
  description = "Desired EKS worker count."
  type        = number
  default     = 2
  validation {
    condition     = var.node_desired_size >= var.node_min_size && var.node_desired_size <= var.node_max_size && floor(var.node_desired_size) == var.node_desired_size && var.node_max_size >= var.node_min_size
    error_message = "node_desired_size must be an integer between node_min_size and node_max_size."
  }
}

variable "node_max_size" {
  description = "Maximum EKS worker count."
  type        = number
  default     = 4
  validation {
    condition     = var.node_max_size >= 1 && floor(var.node_max_size) == var.node_max_size
    error_message = "node_max_size must be a positive integer."
  }
}

variable "node_root_volume_size_gib" {
  description = "Encrypted EBS root volume size for each EKS worker."
  type        = number
  default     = 50
}

variable "tags" {
  description = "Additional resource tags."
  type        = map(string)
  default     = {}
}
