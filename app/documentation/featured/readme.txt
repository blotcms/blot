How to feature a new site
-------------------------

1. Append a line to ./sites.txt in the existing format, note the comma after the name:

example.com Julius Caesar, politician from Rome

   Optionally add a year at the end to set the tenure start date (instead of fetching from the site):

example.com Julius Caesar, politician from Rome, 2019

   End the line with a period to put the site in group 1; the rest are in group 0. The homepage's people strip and Discover's People show as many sites from each group as they can (mix.js):

example.com Julius Caesar, politician from Rome, 2019.

2. Add an image for the site inside the ./avatars folder named for the new host:

example.com.png

3. Run the script to rebuild the list of featured sites in featured.json then commit your changes (including the regenerated images inside app/views/images/featured/):

npm run featured


Sites that turn Discover off
----------------------------

npm run featured asks each site whether it is on Discover (/verify/discover)
and records the answer in featured.json as inDiscover. A site that has turned
Discover off is left off the homepage's people strip and Discover's People
list. The pages read only featured.json, so a site that opts out drops off
them after the next npm run featured, once that featured.json is committed
and deployed. A site that doesn't answer stays on, with a warning.


Ideas
-----

Sort the sites by the latest published post?