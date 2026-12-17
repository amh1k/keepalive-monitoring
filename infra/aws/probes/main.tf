provider "aws" {
  alias  = "fra"
  region = "eu-central-1"
  default_tags {
    tags = { project = "keepalive" }
  }
}

provider "aws" {
  alias  = "iad"
  region = "us-east-1"
  default_tags {
    tags = { project = "keepalive" }
  }
}

provider "aws" {
  alias  = "sin"
  region = "ap-southeast-1"
  default_tags {
    tags = { project = "keepalive" }
  }
}

# Created by infra/aws/bootstrap. IAM is global, so one lookup serves all regions.
data "aws_iam_role" "exec" {
  provider = aws.fra
  name     = "keepalive-probe-exec"
}

module "fra" {
  source    = "../modules/probe"
  providers = { aws = aws.fra }

  region_code          = "fra"
  probe_zip            = var.probe_zip
  secret               = var.probe_secrets["fra"]
  execution_role_arn   = data.aws_iam_role.exec.arn
  bot_url              = var.bot_url
  reserved_concurrency = var.reserved_concurrency
}

module "iad" {
  source    = "../modules/probe"
  providers = { aws = aws.iad }

  region_code          = "iad"
  probe_zip            = var.probe_zip
  secret               = var.probe_secrets["iad"]
  execution_role_arn   = data.aws_iam_role.exec.arn
  bot_url              = var.bot_url
  reserved_concurrency = var.reserved_concurrency
}

module "sin" {
  source    = "../modules/probe"
  providers = { aws = aws.sin }

  region_code          = "sin"
  probe_zip            = var.probe_zip
  secret               = var.probe_secrets["sin"]
  execution_role_arn   = data.aws_iam_role.exec.arn
  bot_url              = var.bot_url
  reserved_concurrency = var.reserved_concurrency
}
