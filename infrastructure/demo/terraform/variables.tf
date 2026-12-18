variable "region" {
  description = "AWS region. Mumbai keeps the data in India."
  type        = string
  default     = "ap-south-1"
}

variable "site_address" {
  description = "The host name people and ABDM reach the demo at. Its DNS A record must point at the server's address."
  type        = string
  default     = "healthguard.anidha.com"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.site_address))
    error_message = "A host name only: lower-case letters, digits, hyphens and dots, with no scheme, port or path."
  }
}

variable "instance_type" {
  description = "ARM server size. t4g.small (2 GB) runs the stack with the swap file the start-up script adds."
  type        = string
  default     = "t4g.small"
}

variable "disk_gb" {
  description = "Size of the server's encrypted disk, which also holds the database."
  type        = number
  default     = 30
}

variable "snapshot_days" {
  description = "How many daily disk snapshots to keep."
  type        = number
  default     = 7
}

variable "route53_zone_id" {
  description = "Route 53 hosted zone to create the DNS record in. Leave empty when the domain's DNS is managed elsewhere."
  type        = string
  default     = ""
}
