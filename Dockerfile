# Use a lightweight Node.js image
FROM node:22-alpine

# Set working directory inside container
WORKDIR /usr/src/app

# Patch Alpine system packages (openssl etc.)
RUN apk upgrade --no-cache

# Install dependencies
COPY package*.json ./
RUN apk add --no-cache python3 make g++ xz-dev && \
    npm ci --omit=dev && \
    apk del python3 make g++

# Copy application code
COPY . .

# Every new connection looks up a name first, and Node does only 4 of these at a
# time. With slow DNS the others waited until they timed out.
ENV UV_THREADPOOL_SIZE=16

# Expose the port the addon listens on
EXPOSE 7000

# Run the server
CMD ["npm", "start"]
