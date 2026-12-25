mock_provider "aws" {}

variables {
  region_code        = "fra"
  probe_zip          = "main.tf"
  secret             = "0123456789abcdef0123456789abcdef"
  execution_role_arn = "arn:aws:iam::123456789012:role/keepalive-probe-exec"
  bot_url            = "https://v2.example.com/bot"
}

run "lambda_shape" {
  command = apply

  assert {
    condition     = aws_lambda_function.probe.runtime == "provided.al2023"
    error_message = "runtime must be provided.al2023"
  }
  assert {
    condition     = aws_lambda_function.probe.architectures == tolist(["arm64"])
    error_message = "architecture must be arm64"
  }
  assert {
    condition     = aws_lambda_function.probe.handler == "bootstrap"
    error_message = "handler must be bootstrap"
  }
  assert {
    condition     = aws_lambda_function.probe.memory_size == 128
    error_message = "memory must be 128 MB"
  }
  assert {
    condition     = aws_lambda_function.probe.timeout == 40
    error_message = "timeout must be 40 s"
  }
  assert {
    condition     = aws_lambda_function.probe.reserved_concurrent_executions == 5
    error_message = "reserved concurrency must be 5"
  }
  assert {
    condition     = nonsensitive(aws_lambda_function.probe.environment[0].variables["KA_REGION"]) == var.region_code
    error_message = "KA_REGION must be the region code"
  }
  assert {
    condition     = nonsensitive(aws_lambda_function.probe.environment[0].variables["KA_PROBE_CANARIES"]) == "https://www.google.com/generate_204,https://www.cloudflare.com/cdn-cgi/trace"
    error_message = "KA_PROBE_CANARIES must be the joined canary list"
  }
}

run "logs_kept_3_days" {
  command = apply

  assert {
    condition     = aws_cloudwatch_log_group.probe.name == "/aws/lambda/keepalive-probe"
    error_message = "log group name"
  }
  assert {
    condition     = aws_cloudwatch_log_group.probe.retention_in_days == 3
    error_message = "logs must be kept 3 days"
  }
}

run "public_url_needs_both_permissions" {
  command = apply

  assert {
    condition     = aws_lambda_function_url.probe.authorization_type == "NONE"
    error_message = "function URL auth must be NONE"
  }
  assert {
    condition     = aws_lambda_permission.url.action == "lambda:InvokeFunctionUrl" && aws_lambda_permission.url.function_url_auth_type == "NONE"
    error_message = "permission.url must allow InvokeFunctionUrl with auth NONE"
  }
  assert {
    condition     = aws_lambda_permission.invoke.action == "lambda:InvokeFunction" && aws_lambda_permission.invoke.invoked_via_function_url == true
    error_message = "permission.invoke must allow InvokeFunction via the function URL (D35)"
  }
  assert {
    condition     = aws_lambda_permission.url.principal == "*" && aws_lambda_permission.invoke.principal == "*"
    error_message = "both permissions must have principal *"
  }
}

run "unreserved_fallback" {
  command = apply

  variables {
    reserved_concurrency = -1
  }

  assert {
    condition     = aws_lambda_function.probe.reserved_concurrent_executions == -1
    error_message = "-1 must deploy an unreserved function"
  }
}

run "short_secret_rejected" {
  command = plan

  variables {
    secret = "0123456789abcdef0123456789abcde"
  }

  expect_failures = [var.secret]
}
