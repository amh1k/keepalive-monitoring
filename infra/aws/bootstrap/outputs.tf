output "deploy_role_arn" {
  value = aws_iam_role.deploy.arn
}

output "state_bucket" {
  value = aws_s3_bucket.state.bucket
}

output "exec_role_arn" {
  value = aws_iam_role.exec.arn
}
