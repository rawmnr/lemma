# Shared contracts

The browser-safe package currently validates the bounded diagnostic request and result shapes and account roles/run states. Keep shared schemas independent from database, filesystem and credential code. Add contracts with each vertical slice; do not define speculative document/annotation APIs before they are needed.
