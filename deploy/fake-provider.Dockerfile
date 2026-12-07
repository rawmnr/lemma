FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
COPY --chown=node:node deploy/fake-provider.mjs ./fake-provider.mjs
USER node
EXPOSE 8080
CMD ["node", "fake-provider.mjs"]
