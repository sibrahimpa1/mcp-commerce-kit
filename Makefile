.PHONY: install dev dashboard test build docker demo screenshots

install:            ## install server + dashboard dependencies
	cd server && npm ci
	cd dashboard && npm ci

dev:                ## server on :8787 with the dashboard built and served
	cd dashboard && npm run build
	cd server && npm run build:ui && DASHBOARD_DIR=../dashboard/dist npm run dev

dashboard:          ## dashboard dev server with hot reload on :5190 (proxies to :8787)
	cd dashboard && npm run dev

test:               ## typecheck + tests
	cd server && npm run typecheck && npm test
	cd dashboard && npm run build

demo:               ## scripted MCP client walk through the funnel (server must be running)
	cd server && npm run demo

screenshots:        ## regenerate docs/screenshots (server must be running)
	cd server && npm run screenshots

docker:             ## one-command start
	docker compose up --build
