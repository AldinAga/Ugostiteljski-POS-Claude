output "endpoint" {
  value     = aws_elasticache_cluster.this.cluster_address
  sensitive = true
}

output "port" {
  value = aws_elasticache_cluster.this.port
}

output "password" {
  value     = var.redis_password
  sensitive = true
}

output "security_group_id" {
  value = aws_security_group.this.id
}