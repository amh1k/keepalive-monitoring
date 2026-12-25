output "function_url" {
  value = aws_lambda_function_url.probe.function_url
}

output "function_name" {
  value = aws_lambda_function.probe.function_name
}
