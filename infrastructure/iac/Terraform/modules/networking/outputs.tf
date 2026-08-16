output "vpc_id" {
  value = aws_vpc.main.id
}

output "subnet_id" {
  value = aws_subnet.private[0].id
}

output "lb_dns_name" {
  value       = aws_lb.main.dns_name
}

output "lb_arn" {
  value = aws_lb.main.id
}

output "target_group_arns" {
  value = { for k, v in aws_lb_target_group.this : k => v.arn }
}

output "app_security_group_id" {
  value = aws_security_group.app.id
}