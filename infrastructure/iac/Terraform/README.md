# Ugostiteljski POS - Terraform Infrastructure

Infrastructure-as-Code for the managed production stack. No Kubernetes — plain
container runtime on managed compute (ECS / containers / VM + Docker).

## Stack provisioned

| Concern        | Resource                                   |
| -------------- | ------------------------------------------ |
| Networking     | VPC, subnets, security groups              |
| Load balancer  | Application LB + target groups + routing   |
| PostgreSQL 16  | Aurora PostgreSQL (managed, encrypted)     |
| Redis 7        | ElastiCache (managed, encrypted, authed)   |
| Object storage | S3 buckets (app data + backups, versioned) |
| Secrets        | SSM Parameter Store (SecureString)         |

## Layout

```
Terraform/
├── main.tf            # Root orchestration of all modules
├── providers.tf       # Cloud provider configuration
├── variables.tf       # Shared variables
├── outputs.tf         # Provisioned endpoints
├── modules/
│   ├── networking/    # VPC + load balancer
│   ├── database/      # Managed PostgreSQL
│   ├── redis/         # Managed Redis
│   ├── storage/       # S3-compatible object storage
│   └── secrets/       # Encrypted secret store
└── environments/
    ├── dev.tfvars
    └── prod.tfvars
```

## Usage

```bash
# 1. Set cloud credentials (env vars for your provider)
export AWS_ACCESS_KEY_ID=...
export AWS_SECRET_ACCESS_KEY=...
export AWS_REGION=eu-central-1

# 2. Initialize and pull providers
terraform init

# 3. Preview changes
terraform plan -var-file=environments/dev.tfvars

# 4. Apply
terraform apply -var-file=environments/dev.tfvars

# 5. Consume outputs
terraform output -json
```

## Notes

- Secrets (`db_password`, `redis_password`) are `sensitive` and should be set
  via `TF_VAR_db_password` env vars, never committed.
- The DB/Redis modules use `var.subnet_id`/`var.vpc_id` from the networking
  module. On a different provider, swap the underlying resources while keeping
  the module interfaces.
- Remote state via S3 backend is recommended before sharing the statefile.
