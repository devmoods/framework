# Example

```bash
cd example

# Configure the app
cp .env.example .env

# Run migrations
bin/server manage migrate up

# Run the application and watch for changes
bin/server index --watch

# Show all API routes
bin/server manage routes

# Generate OpenAPI spec
bin/server manage routes --openapi > openapi.json

# Serve API documentation
scalar document serve openapi.json

# Get index route
http get localhost:4000
```
