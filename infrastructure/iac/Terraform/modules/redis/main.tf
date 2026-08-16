##############################################################################
# Redis Module - Managed ElastiCache (Redis 7)
##############################################################################

resource "aws_security_group" "this" {
  name        = "${var.project}-${var.environment}-redis-sg"
  description = "Redis access"
  vpc_id      = var.vpc_id

  ingress {
    from_port   = 6379
    to_port     = 6379
    protocol    = "tcp"
    cidr_blocks = ["10.0.0.0/16"]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name        = "${var.project}-${var.environment}-redis-sg"
    Environment = var.environment
    Project     = var.project
  }
}

resource "aws_elasticache_subnet_group" "this" {
  name       = "${var.project}-${var.environment}-subnet"
  subnet_ids = [var.subnet_id]
}

resource "aws_elasticache_cluster" "this" {
  cluster_id           = "${var.project}-${var.environment}-redis"
  engine               = "redis"
  engine_version       = "7.1"
  node_type            = "cache.t3.micro"
  num_cache_nodes      = 1
  parameter_group_name = "default.redis7"
  subnet_group_name    = aws_elasticache_subnet_group.this.name
  security_group_ids   = [aws_security_group.this.id]
  port                 = 6379
  auth_token           = var.redis_password
  at_rest_encryption_enabled  = true
  transit_encryption_enabled  = true

  tags = {
    Environment = var.environment
    Project     = var.project
  }
}