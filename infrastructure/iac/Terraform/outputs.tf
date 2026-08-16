##############################################################################
# Ugostiteljski POS - Terraform Outputs
##############################################################################

output "database_endpoint" {
  value       = module.database.endpoint
  description = "PostgreSQL connection endpoint."
  sensitive   = true
}

output "database_port" {
  value       = module.database.port
  description = "PostgreSQL port."
}

output "redis_endpoint" {
  value       = module.redis.endpoint
  description = "Redis endpoint."
  sensitive   = true
}

output "storage_bucket" {
  value       = module.storage.bucket_name
  description = "Object storage bucket name."
}

output "load_balancer_dns" {
  value       = module.networking.lb_dns_name
  description = "Public DNS name of the load balancer."
}

output "secrets_namespace" {
  value       = module.secrets.namespace
  description = "Secrets namespace / store id."
}