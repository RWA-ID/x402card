# xcard

The [X Card](https://x-card.dev) command line. Issue and manage cards with public ENS spend policies, run card programs and merchant names, and pay for x402 checks in USDC on Base.

```sh
npm install -g @xcard/cli
xcard --help
```

Node 22 or later.

## Sign in

Create an API key in the [console](https://x-card.dev/console), then:

```sh
xcard login          # asks for the key without echoing it, or reads XCARD_TOKEN
xcard whoami
```

The key is saved only on this machine, in `~/.config/xcard/config.json`, readable by you alone. `xcard logout` deletes it. In CI, set `XCARD_TOKEN` instead of logging in.

## Cards

```sh
xcard cards issue researcher --limit-tx 50 --limit-monthly 500 --mcc 5734,7372 --approver ops@acme.com
xcard cards policy researcher.acme.xcard.eth --limit-tx 25        # tightening applies at once
xcard cards pay researcher.acme.xcard.eth --amount 12.5 --currency USD --mcc 5734 \
  --merchant "Model Hub" --url https://modelhub.example --payee modelhub.xcard.eth
xcard cards freeze researcher.acme.xcard.eth --reason "lost laptop"
xcard batches preview team.csv     # nothing is issued until: xcard batches start <id>
xcard policy researcher.acme.xcard.eth                            # anyone's public policy, no key needed
```

Loosening a policy becomes an approval for the card's approver. `xcard approvals get <id>` shows its status.

## Card programs

```sh
xcard programs claim acme.com            # publish the DNS TXT record or well-known file it prints
xcard programs verify <claim id>         # acme.xcard.eth is yours
xcard programs wallet-message acme 0xYourBaseWallet    # sign this text with that wallet, then:
xcard programs add-wallet acme 0xYourBaseWallet 0xSignature

export XCARD_PAYER_KEY=…                 # that wallet's key, to pay for card terms
xcard programs setup-card agent-7.acme.xcard.eth --term 3 --limit-tx 50 --limit-monthly 500 --approver ops@acme.com
xcard programs renew agent-7.acme.xcard.eth --term 6
xcard programs cards acme
```

A card term costs 1 USDC for 3 months, 1.75 for 6 or 3 for 12. Terms don't renew automatically.

## Paid checks

```sh
export XCARD_PAYER_KEY=…     # a Base wallet holding USDC: it signs, the facilitator pays the gas
xcard check payee shop.xcard.eth https://shop.example        # 0.01 USDC
xcard check policy researcher.xcard.eth --amount 12.5 --currency USD --mcc 5734   # 0.005 USDC
xcard check tap request.json                                  # 0.005 USDC
```

Every paid command shows the price and asks before it signs. Pass `--yes` in scripts. Payments go only to X Card's Safe `0x5A578eDdD28Bac066464BB2462ff052a65103602`, never above the listed price, and are final. If X Card fails after your payment settles, it refunds the payment from the Safe. Your API key is never sent with a paid call.

## Exit codes

`0` done, `1` the API refused (the error code and message go to stderr), `2` a usage error. Output is JSON, ready for `jq`.

## Disclaimer

X Card is a naming and policy layer, not a bank, card issuer or money transmitter. Card issuing in the console runs in a sandbox. Paid commands move real USDC on Base. See the [disclaimer and terms](https://x-card.dev/legal.html). MIT licensed.
