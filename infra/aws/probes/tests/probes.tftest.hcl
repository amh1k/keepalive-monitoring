mock_provider "aws" {
  alias = "fra"
  mock_data "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/keepalive-probe-exec" }
  }
}

mock_provider "aws" {
  alias = "iad"
}

mock_provider "aws" {
  alias = "sin"
}

variables {
  probe_zip = "main.tf"
  probe_secrets = {
    fra = "fra-0123456789abcdef0123456789abcdef"
    iad = "iad-0123456789abcdef0123456789abcdef"
    sin = "sin-0123456789abcdef0123456789abcdef"
  }
  bot_url = "https://v2.example.com/bot"
}

run "three_regions_and_ka_probes" {
  command = apply

  assert {
    condition     = can(regex("^fra=.+,iad=.+,sin=.+$", output.ka_probes))
    error_message = "ka_probes must list fra, iad and sin"
  }
}

run "secrets_need_all_regions" {
  command = plan

  variables {
    probe_secrets = {
      fra = "fra-0123456789abcdef0123456789abcdef"
      iad = "iad-0123456789abcdef0123456789abcdef"
    }
  }

  expect_failures = [var.probe_secrets]
}
