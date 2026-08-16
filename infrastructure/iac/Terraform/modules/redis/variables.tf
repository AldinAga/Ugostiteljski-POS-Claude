variable "project" {
  type = string
}

variable "environment" {
  type = string
}

variable "region" {
  type = string
}

variable "redis_password" {
  type      = string
  sensitive = true
}

variable "subnet_id" {
  type = string
}

variable "vpc_id" {
  type = string
}