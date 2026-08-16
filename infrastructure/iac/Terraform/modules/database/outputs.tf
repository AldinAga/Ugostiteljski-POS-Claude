output "endpoint" {
  value     = aws_rds_cluster.this.endpoint
  sensitive = true
}

output "port" {
  value = 5432
}

output "db_name" {
  value = aws_rds_cluster.this.database_name
}

output "db_user" {
  value = aws_rds_cluster.this.master_username
}

output "db_password" {
  value     = aws_rds_cluster.this.master_password
  sensitive = true
}

output "security_group_id" {
  value = aws_security_group.this.id
}