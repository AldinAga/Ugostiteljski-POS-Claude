variable "project" {
  type = string
}

variable "environment" {
  type = string
}

variable "region" {
  type = string
}

variable "services" {
  type        = map(string)
  description = "Map of hostname -> service name for LB routing."
}