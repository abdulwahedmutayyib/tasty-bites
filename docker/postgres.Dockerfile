FROM postgres:17.12-alpine3.24
COPY --chmod=0555 docker/postgres-init/000-create-app-role.sh /docker-entrypoint-initdb.d/000-create-app-role.sh
COPY --chmod=0555 docker/postgres-init/002-grant-app-role.sh /docker-entrypoint-initdb.d/002-grant-app-role.sh
