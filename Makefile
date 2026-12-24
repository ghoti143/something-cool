# Runs every project's tests. Web demos share one runner; each cli project brings its own Makefile.
CLI := $(patsubst %/Makefile,%,$(wildcard cli/*/Makefile))

.PHONY: test test-web test-cli $(CLI)
test: test-web test-cli

test-web:
	node --test web/*/test/*.test.mjs

test-cli: $(CLI)
$(CLI):
	$(MAKE) -C $@ test
