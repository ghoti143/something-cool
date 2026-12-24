# Runs every project's tests. Web demos share one runner; each cli project brings its own Makefile.
CLI := $(patsubst %/Makefile,%,$(wildcard cli/*/Makefile))

.PHONY: test test-web test-cli wasm $(CLI)
test: test-web test-cli

test-web:
	node --test web/*/test/*.test.mjs runtime/test/*.test.mjs

test-cli: $(CLI)
$(CLI):
	$(MAKE) -C $@ test

# Rebuild the .wasm files behind the browser versions of the cli projects. Needs the tools named in the script.
wasm:
	./runtime/build.sh
