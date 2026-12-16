# pera demo contract: test, build and deploy with cargo and stellar-cli (README.md).
# The deployer key stays in stellar-cli's own config on the developer's machine, never in the repo.

NETWORK  ?= testnet
DEPLOYER ?= pera-demo-deployer
# Circle's testnet USDC SAC (USDC.sac in packages/core/src/constants.ts): the constructor argument.
USDC_SAC ?= CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
# sha256("pera-demo-v1"). The same deployer and salt give the same contract id after a testnet
# reset; SALT= (empty) deploys with a random salt and a new id.
SALT     ?= 644e6c96cb0389e80dc1b0aef43ddf0033837793cdd5628fb924f00364375a7c
WASM     ?= target/wasm32v1-none/release/pera_demo.wasm

.PHONY: test build deploy fmt clean

test:
	cargo test

build:
	stellar contract build

deploy: build
	stellar contract deploy --wasm $(WASM) --source $(DEPLOYER) --network $(NETWORK) $(if $(SALT),--salt $(SALT)) -- --usdc $(USDC_SAC)

fmt:
	cargo fmt

clean:
	cargo clean
