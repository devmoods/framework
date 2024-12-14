# Example

```bash
cd example

# Configure the app
cp .env.example .env

# Run migrations
bin/dx manage migrate up

# Run the application and watch for changes
bin/dx index --watch

# Show all API routes
bin/dx manage routes

# Get index route
http get localhost:4000
```
