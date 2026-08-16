output "bucket_name" {
  value = aws_s3_bucket.this.id
}

output "endpoint" {
  value = "s3.${data.aws_region.current.name}.amazonaws.com"
}

output "access_key" {
  value     = aws_iam_access_key.this.id
  sensitive = true
}

output "secret_key" {
  value     = aws_iam_access_key.this.secret
  sensitive = true
}