##############################################################################
# Development environment variables (tfvars)
##############################################################################

environment = "dev"
region      = "eu-central-1"
domain      = "dev.pos.example.com"

db_name        = "ugpos"
db_user        = "ugpos"
db_password    = "CHANGE_ME_DEV_DB_PASSWORD"
db_version     = "16"
db_instance_class = "db.t4g.small"

redis_password = "CHANGE_ME_DEV_REDIS_PASSWORD"

cloud_api_image     = "ghcr.io/ugpos/cloud-api:dev"
site_gateway_image  = "ghcr.io/ugpos/site-gateway:dev"
