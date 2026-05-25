const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cheerio = require('cheerio');
const puppeteer = require('puppeteer');
const { Parser } = require('json2csv');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;

// HELPER: Validate and clean URLs
function cleanUrl(url) {
    if (!url) return null;
    let clean = url.trim();
    if (!/^https?:\/\//i.test(clean)) {
        clean = 'http://' + clean;
    }
    return clean;
}

// HELPER: Strip letters from phone numbers, keeping only digits and standard symbols (+, -, spaces)
function cleanPhoneNumber(phone) {
    if (!phone || phone === 'N/A') return 'N/A';
    // Remove all English/German letters
    let cleaned = phone.replace(/[a-zA-Z]/g, '').trim();
    // Remove leading punctuation noise but preserve "+"
    cleaned = cleaned.replace(/^[^+\d]+/, '').trim();
    // Reduce multiple consecutive spaces to a single space
    cleaned = cleaned.replace(/\s+/g, ' ');
    
    // If no numbers are left, default to N/A
    if (!/\d/.test(cleaned)) return 'N/A';
    return cleaned;
}

// HELPER: Check if listing belongs to a school
function isSchool(name, website) {
    const schoolKeywords = [
        'schule', 'school', 'gymnasium', 'akademie', 'academy', 
        'hochschule', 'universit', 'kolleg', 'kita', 'kindergarten',
        'grundschule', 'realschule', 'volkshochschule'
    ];
    const lowerName = (name || '').toLowerCase();
    const lowerWeb = (website || '').toLowerCase();

    return schoolKeywords.some(keyword => lowerName.includes(keyword) || lowerWeb.includes(keyword));
}

// HELPER: Check if email matches allowed prefixes (info, bewerbung, or person names)
function isAllowedEmail(email) {
    if (!email) return false;
    const [prefix] = email.split('@');
    const lowerPrefix = prefix.toLowerCase();

    // 1. Explicitly allowed generic prefixes
    if (['info', 'bewerbung', 'bewerbungen', 'jobs', 'karriere'].includes(lowerPrefix)) {
        return true;
    }

    // 2. Explicitly blocked generic/system prefixes (not personal names)
    const blockedPrefixes = [
        'support', 'admin', 'webmaster', 'newsletter', 'noreply', 'no-reply',
        'kontakt', 'contact', 'service', 'booking', 'hallo', 'hello', 'datenschutz',
        'privacy', 'sales', 'marketing', 'office', 'poststelle', 'impressum', 'feedback',
        'team', 'help', 'billing', 'enquiry', 'enquiries', 'web', 'post', 'mail'
    ];

    if (blockedPrefixes.includes(lowerPrefix)) {
        return false;
    }

    // 3. Detect person names:
    // Personal business emails typically contain a dot (e.g., m.schmidt, john.doe),
    // an underscore (john_doe), a hyphen (john-doe), or are just a standard name string.
    const isPersonPattern = /^[a-z]{1,2}[._-][a-z]+|[a-z]{3,20}$/i.test(lowerPrefix);

    return isPersonPattern;
}

// HELPER: Extract email addresses using regex and filter them
function extractAndFilterEmails(text) {
    if (!text) return [];
    const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,10}/g;
    const matches = text.match(emailRegex) || [];
    
    // Deduplicate and apply allowed email filters
    const validEmails = matches
        .map(email => email.toLowerCase().trim())
        .filter(email => isAllowedEmail(email));

    return [...new Set(validEmails)];
}

// HELPER: Look for potential contact pages
function findContactLinks($, baseUrl) {
    const keywords = ['kontakt', 'contact', 'impressum', 'about', 'uber', 'karriere', 'careers'];
    const links = [];
    
    $('a').each((i, elem) => {
        const href = $(elem).attr('href');
        if (!href) return;
        
        const lowerHref = href.toLowerCase();
        const hasKeyword = keywords.some(keyword => lowerHref.includes(keyword));
        
        if (hasKeyword) {
            try {
                const absoluteUrl = new URL(href, baseUrl).href;
                links.push(absoluteUrl);
            } catch (e) {
                // Ignore malformed URLs
            }
        }
    });
    
    return [...new Set(links)].slice(0, 4);
}

// POST: Google Maps Live Puppeteer Scraper with Filters
app.post('/api/search', async (req, res) => {
    const { query, limit } = req.body;
    const maxResults = parseInt(limit) || 20;
    console.log(`Starting Live Google Maps search for: "${query}" (Limit: ${maxResults})`);

    let browser;
    try {
        browser = await puppeteer.launch({
            headless: "new",
            args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
        });

        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36");

        const searchUrl = `https://www.google.com/maps/search/${encodeURIComponent(query)}`;
        await page.goto(searchUrl, { waitUntil: 'networkidle2' });

        // Handle European Cookie Consent Dialog
        try {
            const consentButtonSelector = 'form[action*="consent.google.com"] button, button[aria-label*="akzeptieren"], button[aria-label*="Accept all"]';
            await page.waitForSelector(consentButtonSelector, { timeout: 3000 });
            await page.click(consentButtonSelector);
            await page.waitForNavigation({ waitUntil: 'networkidle2' });
        } catch (e) {
            // Consent dialog didn't appear
        }

        const resultsSelector = 'div[role="feed"]';
        try {
            await page.waitForSelector(resultsSelector, { timeout: 5000 });
        } catch (err) {
            console.log("Results panel not loaded. Proceeding with page content.");
        }

        console.log("Scrolling search results...");
        let itemsCount = 0;
        let previousHeight = 0;

        while (itemsCount < maxResults * 1.5) { // Load slightly more items to account for filtered duplicates/schools
            const currentItems = await page.$$('a[href*="/maps/place/"]');
            itemsCount = currentItems.length;

            if (itemsCount >= maxResults * 1.5) break;

            await page.evaluate((selector) => {
                const feed = document.querySelector(selector);
                if (feed) {
                    feed.scrollTop = feed.scrollHeight;
                } else {
                    window.scrollBy(0, 1000);
                }
            }, resultsSelector);

            await new Promise(r => setTimeout(r, 2000));

            const currentHeight = await page.evaluate((selector) => {
                const feed = document.querySelector(selector);
                return feed ? feed.scrollHeight : document.body.scrollHeight;
            }, resultsSelector);

            if (currentHeight === previousHeight) break;
            previousHeight = currentHeight;
        }

        const listings = await page.evaluate(() => {
            const results = [];
            const links = document.querySelectorAll('a[href*="/maps/place/"]');
            
            links.forEach(link => {
                const card = link.closest('div[role="article"]') || link.parentElement;
                if (!card) return;

                const nameElement = card.querySelector('div.fontHeadlineSmall, div.qbfVib');
                const name = nameElement ? nameElement.textContent.trim() : "Unknown Name";

                let phone = "N/A";
                let website = "N/A";

                const textBlocks = Array.from(card.querySelectorAll('span, div'));
                textBlocks.forEach(block => {
                    const text = block.textContent.trim();
                    if (/^\+?[0-9\s\-()]{7,20}$/.test(text) && !text.includes('·') && !text.includes('open')) {
                        phone = text;
                    }
                });

                const webButton = card.querySelector('a[data-value="Website"]');
                if (webButton) {
                    website = webButton.getAttribute('href') || "N/A";
                }

                results.push({ name, phone, website });
            });
            return results;
        });

        const detailedResults = [];
        const seenWebsites = new Set();

        console.log("Analyzing extracted targets...");

        for (let i = 0; i < listings.length; i++) {
            if (detailedResults.length >= maxResults) break;

            const item = listings[i];

            // 1. Skip if it is a school
            if (isSchool(item.name, item.website)) {
                console.log(`Skipped (School Detected): ${item.name}`);
                continue;
            }

            // 2. Fetch details from sub-pane if listing lacks website/phone in list view
            if (item.phone === "N/A" || item.website === "N/A") {
                try {
                    const elements = await page.$$('a[href*="/maps/place/"]');
                    if (elements[i]) {
                        await elements[i].click();
                        await new Promise(r => setTimeout(r, 1500));

                        const details = await page.evaluate(() => {
                            const websiteElem = document.querySelector('a[data-item-id="authority"]');
                            const phoneElem = document.querySelector('button[data-item-id^="phone:tel:"]');
                            return {
                                website: websiteElem ? websiteElem.getAttribute('href') : "N/A",
                                phone: phoneElem ? phoneElem.getAttribute('data-item-id').replace('phone:tel:', '').trim() : "N/A"
                            };
                        });

                        item.website = details.website !== "N/A" ? details.website : item.website;
                        item.phone = details.phone !== "N/A" ? details.phone : item.phone;
                    }
                } catch (clickErr) {
                    // Ignore and use available data
                }
            }

            // 3. Format and clean the phone number
            const finalPhone = cleanPhoneNumber(item.phone);

            // 4. Skip and eliminate duplicated websites
            let finalWebsite = item.website;
            if (finalWebsite && finalWebsite !== "N/A") {
                try {
                    const parsedUrl = new URL(cleanUrl(finalWebsite));
                    const domain = parsedUrl.hostname.replace('www.', '');

                    if (seenWebsites.has(domain)) {
                        console.log(`Skipped (Duplicate Website Domain): ${domain}`);
                        continue; 
                    }
                    seenWebsites.add(domain);
                } catch (err) {
                    // Fail-safe if URL parsing fails
                }
            }

            detailedResults.push({
                "Company Name": item.name,
                "Phone Number": finalPhone,
                "Website": finalWebsite
            });
        }

        await browser.close();

        if (detailedResults.length === 0) {
            return res.status(404).json({ error: "No listings matched your criteria." });
        }

        const json2csvParser = new Parser();
        const csv = json2csvParser.parse(detailedResults);
        
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=leads.csv');
        return res.status(200).send(csv);

    } catch (error) {
        console.error("Puppeteer processing error:", error);
        if (browser) await browser.close();
        res.status(500).json({ error: "An unexpected error occurred during processing." });
    }
});

// POST: Website Email Scraper with Specific Email Filters
app.post('/api/scrape-emails', async (req, res) => {
    const { items } = req.body;
    if (!items || !Array.isArray(items)) {
        return res.status(400).json({ error: "Invalid data format" });
    }

    console.log(`Searching emails on ${items.length} websites...`);
    const updatedItems = [];

    for (let item of items) {
        const companyName = item["Company Name"] || item["company name"] || "N/A";
        const websiteInput = item["Website"] || item["website"];
        const cleanWebsite = cleanUrl(websiteInput);
        let foundEmails = [];

        // Skip processing if website belongs to a school
        if (isSchool(companyName, websiteInput)) {
            console.log(`Skipping Email Scraping for: ${companyName} (School Detected)`);
            continue;
        }

        if (cleanWebsite && !cleanWebsite.includes('example.com') && !cleanWebsite.includes('example-')) {
            console.log(`Crawling: ${cleanWebsite}`);
            try {
                const response = await axios.get(cleanWebsite, { 
                    timeout: 6000, 
                    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
                });
                
                // Extract and filter emails from homepage HTML
                foundEmails = foundEmails.concat(extractAndFilterEmails(response.data));

                // If no matching emails found, check subpages (Contact, Careers)
                if (foundEmails.length === 0) {
                    const $ = cheerio.load(response.data);
                    const contactLinks = findContactLinks($, cleanWebsite);
                    
                    for (const link of contactLinks) {
                        try {
                            console.log(`Checking subpage: ${link}`);
                            const subResponse = await axios.get(link, { 
                                timeout: 4000,
                                headers: { 'User-Agent': 'Mozilla/5.0' }
                            });
                            const subEmails = extractAndFilterEmails(subResponse.data);
                            if (subEmails.length > 0) {
                                foundEmails = foundEmails.concat(subEmails);
                                break; 
                            }
                        } catch (subErr) {
                            // Proceed on error
                        }
                    }
                }
            } catch (err) {
                console.log(`Failed to reach: ${cleanWebsite}`);
            }
        }

        const finalEmails = [...new Set(foundEmails)].join('; ');
        
        updatedItems.push({
            "Company Name": companyName,
            "Phone Number": cleanPhoneNumber(item["Phone Number"] || item["phone number"]),
            "Website": websiteInput || "N/A",
            "Emails Found": finalEmails || "None Found"
        });
    }

    try {
        const json2csvParser = new Parser();
        const csv = json2csvParser.parse(updatedItems);
        
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=leads_with_emails.csv');
        return res.status(200).send(csv);
    } catch (csvErr) {
        res.status(500).json({ error: "Failed to generate output CSV file." });
    }
});

app.listen(PORT, () => {
    console.log(`Backend service is online on port ${PORT}`);
});