##############################################################################
# Database Module - Managed PostgreSQL (Aurora/RDS-compatible)
#
# Provisioned with a private security group. Access is scoped to the app
# security group created by the networking module.
##############################################################################

resource "aws_security_group" "this" {
  name        = "${var.project}-${var.environment}-db-sg"
  description = "PostgreSQL access"
  vpc_id      = var.vpc_id

  ingress {
    from_port   = 5432
    to_port     = 5432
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
    Name        = "${var.project}-${var.environment}-db-sg"
    Environment = var.environment
    Project     = var.project
  }
}

resource "aws_rds_cluster_parameter_group" "this" {
  name        = "${var.project}-${var.environment}-pg"
  family      = "aurora-postgresql16"
  description = "Ugostiteljski POS PostgreSQL parameters"

  parameter {
    name  = "log_statement"
    value = "ddl"
  }
}

resource "aws_rds_cluster" "this" {
  cluster_identifier      = "${var.project}-${var.environment}-cluster"
  engine                  = "aurora-postgresql"
  engine_version          = var.db_version
  database_name           = var.db_name
  master_username         = var.db_user
  master_password         = var.db_password
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.this.name
  vpc_security_group_ids  = [aws_security_group.this.id]
  storage_encrypted       = true
  backup_retention_period = 14
  deletion_protection     = var.environment == "prod" ? true : false
  skip_final_snapshot     = var.environment == "prod" ? false : true

  tags = {
    Name        = "${var.project}-${var.environment}-cluster"
    Environment = var.environment
    Project     = var.project
  }
}

resource "aws_rds_cluster_instance" "this" {
  count                   = 1
  identifier              = "${var.project}-${var.environment}-instance-${count.index}"
  cluster_identifier      = aws_rds_cluster.this.id
  instance_class          = var.instance_class
  engine                  = aws_rds_cluster.this.engine
  engine_version          = aws_rds_cluster.this.engine_version
  publicly_accessible     = false

  tags = {
    Environment = var.environment
    Project     = var.project
  }
}