# DeMoD GSN Discord Bot - Deno Runtime
FROM denoland/deno:alpine-2.1.4

WORKDIR /app

# Copy bot code (files are owned by root by default)
COPY bot.ts .

# Change ownership of the app directory to the 'deno' user
RUN chown -R deno:deno /app

# Switch to the existing non-root user provided by the base image
USER deno

# Cache dependencies as the 'deno' user
# This ensures the cache is writable by the process at runtime

RUN deno cache bot.ts

# Health check port
EXPOSE 3000

# Run the bot
CMD ["deno", "run", "--allow-net", "--allow-env", "bot.ts"]
