##############################################################################
# Storage Module - S3-compatible object storage
# Buckets: app-data (receipts, menu images), backups
##############################################################################

data "aws_region" "current" {}

resource "aws_s3_bucket" "this" {
  bucket        = "${var.project}-${var.environment}-data"
  force_destroy = var.environment != "prod"

  tags = {
    Environment = var.environment
    Project     = var.project
  }
}

resource "aws_s3_bucket" "backups" {
  bucket        = "${var.project}-${var.environment}-backups"
  force_destroy = var.environment != "prod"

  tags = {
    Environment = var.environment
    Project     = var.project
  }
}

resource "aws_s3_bucket_versioning" "this" {
  bucket = aws_s3_bucket.this.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_versioning" "backups" {
  bucket = aws_s3_bucket.backups.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  bucket = aws_s3_bucket.this.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# Service account with scoped read/write access to the data bucket
resource "aws_iam_user" "this" {
  name = "${var.project}-${var.environment}-storage"
}

resource "aws_iam_policy" "this" {
  name        = "${var.project}-${var.environment}-storage-policy"
  description = "Scoped object storage access"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = [aws_s3_bucket.this.arn]
      },
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = ["${aws_s3_bucket.this.arn}/*"]
      }
    ]
  })
}

resource "aws_iam_user_policy_attachment" "this" {
  user       = aws_iam_user.this.name
  policy_arn = aws_iam_policy.this.arn
}

resource "aws_iam_access_key" "this" {
  user = aws_iam_user.this.name
}