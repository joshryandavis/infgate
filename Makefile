.PHONY: install link check check-dsh typecheck test serve service uninstall-service models stats

DSH_PLUGIN := integrations/dsh-llm-infgate

# The DSH plugin is its own package; build it before mounting it in a profile.
check-dsh:
	cd $(DSH_PLUGIN) && pnpm install --frozen-lockfile && pnpm run typecheck && pnpm test && pnpm run build

install:
	pnpm install --frozen-lockfile

# Put `infgate` on PATH.
link:
	mkdir -p $(HOME)/.local/bin
	ln -sf $(CURDIR)/src/cli.ts $(HOME)/.local/bin/infgate

check: typecheck test

typecheck:
	pnpm exec tsc --noEmit

test:
	pnpm exec vitest run

serve:
	node src/cli.ts serve

# Register and start the launchd agent (dev.infgate).
service:
	node src/cli.ts install

uninstall-service:
	node src/cli.ts uninstall

models:
	node src/cli.ts models

stats:
	node src/cli.ts stats
