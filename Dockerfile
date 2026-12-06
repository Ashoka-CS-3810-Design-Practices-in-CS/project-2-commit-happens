# AWS-INTEGRATION [7: compute]
# The image that runs on AWS (ECS Fargate, Elastic Beanstalk Docker platform or
# App Runner). Build it, push it to Amazon ECR, and point the service at it:
#   docker build -t ashoka-library .
#   docker tag ashoka-library <account>.dkr.ecr.<region>.amazonaws.com/ashoka-library:latest
#   docker push <account>.dkr.ecr.<region>.amazonaws.com/ashoka-library:latest
# No secrets are baked in: configuration arrives as environment variables and
# through Secrets Manager at start-up (src/config.js).
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY migrations ./migrations
COPY public ./public
COPY src ./src
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
