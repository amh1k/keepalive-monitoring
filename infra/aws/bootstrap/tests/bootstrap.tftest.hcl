mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
}

variables {
  budget_email = "ops@example.com"
}

run "trust_is_the_production_environment" {
  command = apply

  assert {
    condition     = jsondecode(aws_iam_role.deploy.assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] == "repo:amh1k/keepalive-monitoring:environment:production"
    error_message = "the deploy role must trust only the production environment"
  }
  assert {
    condition     = jsondecode(aws_iam_role.deploy.assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:aud"] == "sts.amazonaws.com"
    error_message = "the deploy role must require aud sts.amazonaws.com"
  }
}

run "no_wildcard_resources" {
  command = apply

  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
      contains(s.Action, "logs:DescribeLogGroups") || !contains(s.Resource, "*")
    ])
    error_message = "only logs:DescribeLogGroups may use Resource *"
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
      s.Resource == [aws_iam_role.exec.arn] && s.Condition.StringEquals["iam:PassedToService"] == "lambda.amazonaws.com"
      if contains(s.Action, "iam:PassRole")
    ])
    error_message = "iam:PassRole must be limited to the exec role and lambda.amazonaws.com"
  }
  assert {
    condition = length([
      for s in jsondecode(aws_iam_role_policy.deploy.policy).Statement : s if contains(s.Action, "iam:PassRole")
    ]) == 1
    error_message = "the deploy policy must have one PassRole statement"
  }
}

run "budget_is_one_dollar" {
  command = apply

  assert {
    condition     = aws_budgets_budget.monthly.limit_amount == "1.0" && aws_budgets_budget.monthly.limit_unit == "USD"
    error_message = "the budget must be 1.0 USD"
  }
  assert {
    condition = alltrue([
      for n in aws_budgets_budget.monthly.notification : n.subscriber_email_addresses == toset([var.budget_email])
    ]) && length(aws_budgets_budget.monthly.notification) == 2
    error_message = "both notifications must go to budget_email"
  }
}
