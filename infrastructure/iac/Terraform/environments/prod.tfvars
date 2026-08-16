##############################################################################
# Production environment variables (tfvars)
# Copy to env-specific values. NEVER commit real secrets.
##############################################################################

environment = "prod"
region      = "eu-central-1"
domain      = "pos.example.com"

db_name        = "ugpos"
db_user        = "ugpos"
db_password    = "CHANGE_ME_PROD_DB_PASSWORD"
db_version     = "16"
db_instance_class = "db.t4g.small"

redis_password = "CHANGE_ME_PROD_REDIS_PASSWORD"

cloud_api_image     = "ghcr.io/ugpos/cloud-api:latest"
site_gateway_image  = "ghcr.io/ugpos/site-gateway:latest"
