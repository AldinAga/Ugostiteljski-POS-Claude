##############################################################################
# Ugostiteljski POS - Terraform Root Configuration
#
# Managed infrastructure via cloud provider(s).
# NOTE: This is provider-agnostic scaffolding. Choose your provider in
#       providers.tf (AWS / GCP / DigitalOcean / Hetzner / Scaleway...).
#
# Usage:
#   terraform init
#   terraform plan -var-file=environments/prod.tfvars
#   terraform apply  -var-file=environments/prod.tfvars
##############################################################################

terraform {
  required_version = ">= 1.5"

  required_providers {
    # Uncomment the provider you use and pin a version.
    #
    # aws = {
    #   source  = "hashicorp/aws"
    #   version = "~> 5.0"
    # }
    #
    # digitalocean = {
    #   source  = "digitalocean/digitalocean"
    #   version = "~> 2.0"
    # }
  }

  # Remote state (recommended for real environments).
  # backend "s3" {
  #   bucket         = "ugpos-tfstate"
  #   key            = "ugpos/infrastructure.tfstate"
  #   region         = "eu-central-1"
  #   dynamodb_table = "ugpos-tfstate-lock"
  # }
}

##############################################################################
# Networking / Load Balancer
##############################################################################
module "networking" {
  source = "./modules/networking"

  project     = var.project
  environment = var.environment
  region      = var.region

  # Public endpoints routed to the load balancer
  services = {
    "api.${var.domain}"  = "cloud-api"
    "app.${var.domain}"  = "site-gateway"
  }
}

##############################################################################
# Managed PostgreSQL
##############################################################################
module "database" {
  source = "./modules/database"

  project        = var.project
  environment    = var.environment
  region         = var.region
  db_name        = var.db_name
  db_user        = var.db_user
  db_password    = var.db_password
  db_version     = var.db_version
  instance_class = var.db_instance_class
  subnet_id      = module.networking.subnet_id
  vpc_id         = module.networking.vpc_id
}

##############################################################################
# Redis
##############################################################################
module "redis" {
  source = "./modules/redis"

  project     = var.project
  environment = var.environment
  region      = var.region
  redis_password = var.redis_password
  subnet_id   = module.networking.subnet_id
  vpc_id      = module.networking.vpc_id
}

##############################################################################
# S3-compatible Object Storage (receipts, menu images, backups)
##############################################################################
module "storage" {
  source = "./modules/storage"

  project     = var.project
  environment = var.environment
}

##############################################################################
# Secrets (DB + Redis + storage credentials in a vault)
##############################################################################
module "secrets" {
  source = "./modules/secrets"

  project     = var.project
  environment = var.environment

  secret_values = {
    "DB_HOST"     = module.database.endpoint
    "DB_PORT"     = module.database.port
    "DB_NAME"     = module.database.db_name
    "DB_USER"     = module.database.db_user
    "DB_PASSWORD" = module.database.db_password
    "REDIS_HOST"  = module.redis.endpoint
    "REDIS_PORT"  = module.redis.port
    "REDIS_PASSWORD" = module.redis.password
    "S3_ENDPOINT" = module.storage.endpoint
    "S3_BUCKET"   = module.storage.bucket_name
    "S3_ACCESS_KEY"  = module.storage.access_key
    "S3_SECRET_KEY"  = module.storage.secret_key
  }

  depends_on = [module.database, module.redis, module.storage]
}

locals {
  api_endpoint = "https://api.${var.domain}"
}