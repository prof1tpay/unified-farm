SHELL := /bin/bash

.PHONY: up down migrate test typecheck

up:
	docker compose up -d --build

down:
	docker compose down

migrate:
	@for f in db/migrations/hotspot/*.sql; do \
		echo "applying $$f"; \
		docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U farm -d farm < "$$f" || exit 1; \
	done

test:
	pnpm --dir apps/hotspot test

typecheck:
	pnpm --dir apps/hotspot typecheck
