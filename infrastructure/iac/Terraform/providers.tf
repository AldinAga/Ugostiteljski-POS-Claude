##############################################################################
# Ugostiteljski POS - Provider Configuration
##############################################################################

# ---- Cloud provider (pick ONE) -----------------------------------------
#
# The modules below are written provider-agnostically with variable inputs
# (vpc_id, subnet_id, instance_class, etc.). Attach your provider's native
# data sources to populate these inputs as needed.

provider "aws" {
  region = var.region
  # Access keys come from standard AWS env vars:
  #   AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY
}

# Load-balancer / VPC lookups if on AWS:
# data "aws_vpc" "main" { tags = { Name = "ugpos-${var.environment}" } }
# data "aws_subnets" "private" { filter { name = "vpc-id" values = [data.aws_vpc.main.id] } }