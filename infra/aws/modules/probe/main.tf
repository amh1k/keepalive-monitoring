locals {
  function_name = "keepalive-probe"
}

resource "aws_cloudwatch_log_group" "probe" {
  name              = "/aws/lambda/${local.function_name}"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "probe" {
  function_name                  = local.function_name
  role                           = var.execution_role_arn
  runtime                        = "provided.al2023"
  architectures                  = ["arm64"]
  handler                        = "bootstrap"
  filename                       = var.probe_zip
  source_code_hash               = filebase64sha256(var.probe_zip)
  memory_size                    = var.memory_mb
  timeout                        = var.timeout_s
  reserved_concurrent_executions = var.reserved_concurrency

  environment {
    variables = {
      KA_REGION         = var.region_code
      KA_PROBE_SECRET   = var.secret
      KA_PROBE_CANARIES = join(",", var.canaries)
      KA_BOT_URL        = var.bot_url
    }
  }

  # The log group exists first, so Lambda never creates one without a retention.
  depends_on = [aws_cloudwatch_log_group.probe]
}

resource "aws_lambda_function_url" "probe" {
  function_name      = aws_lambda_function.probe.function_name
  authorization_type = "NONE" # batches are HMAC-signed and checked in code
  invoke_mode        = "BUFFERED"
}

# A public function URL needs both permissions (D35): since October 2025 a URL without
# the InvokeFunction one returns 403, and OpenTofu doesn't add it on its own.
resource "aws_lambda_permission" "url" {
  statement_id           = "FunctionURLAllowPublicAccess"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.probe.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "invoke" {
  statement_id             = "FunctionURLAllowInvokeAction"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.probe.function_name
  principal                = "*"
  invoked_via_function_url = true

  # One after the other: both change the function's resource policy, and AWS can answer
  # parallel changes with a conflict even though it saved the permission.
  depends_on = [aws_lambda_permission.url]
}
