IMAGE ?= ghcr.io/tuor4eg/reality-builder:latest
DOCKER ?= docker
WAIT_TIMEOUT ?= 120

.DEFAULT_GOAL := help
.PHONY: help dev push deploy

help:
	@printf '%s\n' \
		'make dev     — локальный запуск приложения' \
		'make push    — собрать образ и отправить в GHCR' \
		'make deploy  — на прод-сервере скачать образ и обновить приложение' \
		'IMAGE=...    — переопределить образ и тег для push/deploy'

dev:
	npm run dev

# Build locally; credentials and runtime settings stay outside the image.
push:
	$(DOCKER) build --pull -t "$(IMAGE)" .
	$(DOCKER) push "$(IMAGE)"

# Run on the production host from the project directory with its own .env.
# --no-build prevents accidentally building a different image on the server.
deploy:
	IMAGE="$(IMAGE)" $(DOCKER) compose pull app
	IMAGE="$(IMAGE)" $(DOCKER) compose up -d --no-build --wait --wait-timeout "$(WAIT_TIMEOUT)" app
