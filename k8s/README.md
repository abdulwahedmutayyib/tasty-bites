# Tasty Bites Kubernetes deployment

The Kustomize base deploys the API and both static frontends behind an NGINX Ingress. PostgreSQL and Redis are external managed services; their TLS-enabled connection URLs and the JWT secret are supplied in the Ansible Vault Secret `tasty-bites-secrets`. Images use the same deployment and container names as `.gitlab-ci.yml`.

The API uses the `menu-uploads` ReadWriteOnce PVC mounted at `/app/uploads`. Its deployment has one replica and a recreate strategy so two pods do not concurrently mount a single-writer volume. Use an RWX storage class or implement the S3 adapter before scaling API replicas. The API sets upload files to `/uploads/menu/<uuid>.<ext>`; Ingress routes `/uploads/` to the API. Only `/api/admin/menu` receives the 6 MB NGINX Ingress body limit.

Replace `tasty-bites.example.com` with the deployment hostname and configure TLS on the Ingress before exposing it publicly. Install an NGINX Ingress controller and a default or explicit CSI-backed storage class first. Secrets are intentionally absent from this directory; the Ansible Vault deployment playbook creates them.

Render and validate locally:

```sh
kubectl kustomize k8s
kubectl apply --dry-run=client -k k8s
helm lint helm/tasty-bites
helm template tasty-bites helm/tasty-bites
```

For a live cluster, first apply the namespace, then let `infra/ansible/deploy-k8s.yml` apply the Vault-backed application and image-pull Secrets and the workload manifests.
