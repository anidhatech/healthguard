output "region" {
  value = var.region
}

output "site_address" {
  value = var.site_address
}

output "public_ip" {
  description = "Point the DNS A record for the site address at this."
  value       = aws_eip.server.public_ip
}

output "instance_id" {
  value = aws_instance.server.id
}

output "registry" {
  description = "The private image registry the deploy pushes to."
  value       = local.registry
}

output "callback_url" {
  description = "The callback (bridge) address to save on the ABDM sandbox portal."
  value       = "https://${var.site_address}"
}
