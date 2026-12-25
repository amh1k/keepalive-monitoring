output "function_urls" {
  value = {
    fra = module.fra.function_url
    iad = module.iad.function_url
    sin = module.sin.function_url
  }
}

# The value of KA_PROBES on the VM.
output "ka_probes" {
  value = "fra=${module.fra.function_url},iad=${module.iad.function_url},sin=${module.sin.function_url}"
}
