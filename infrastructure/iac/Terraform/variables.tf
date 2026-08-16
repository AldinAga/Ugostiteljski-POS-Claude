##############################################################################
# Ugostiteljski POS - Terraform Variables
##############################################################################

variable "project" {
  type        = string
  description = "Project name used as a resource prefix."
  default     = "ugpos"
}

variable "environment" {
  type        = string
  description = "Deployment environment (dev / staging / prod)."
  default     = "dev"
}

variable "region" {
  type        = string
  description = "Cloud region for resources."
  default     = "eu-central-1"
}

variable "domain" {
  type        = string
  description = "Primary domain for the POS (e.g. ugpos.example.com)."
  default     = "example.com"
}

##############################################################################
# Database
##############################################################################

variable "db_name" {
  type        = string
  description = "PostgreSQL database name."
  default     = "ugpos"
}

variable "db_user" {
  type        = string
  description = "PostgreSQL admin username."
  default     = "ugpos"
}

variable "db_password" {
  type        = string
  description = "PostgreSQL admin password. Override via tfvars or env."
  sensitive   = true
}

variable "db_version" {
  type        = string
  description = "PostgreSQL major version."
  default     = "16"
}

variable "db_instance_class" {
  type        = string
  description = "Provider-specific DB instance/tier size."
  default     = "db.t4g.small"
}

##############################################################################
# Redis
##############################################################################

variable "redis_password" {
  type        = string
  description = "Redis auth password."
  sensitive   = true
}

##############################################################################
# Cloud API / Site Gateway
##############################################################################

variable "cloud_api_image" {
  type        = string
  description = "Container image for cloud-api."
  default     = "ghcr.io/ugpos/cloud-api:latest"
}

variable "site_gateway_image" {
  type        = string
  description = "Container image for site-gateway."
  default     = "ghcr.io/ugpos/site-gateway:latest"
}