import { Lambda } from '@aws-sdk/client-lambda'
import AdmZip from 'adm-zip'
import { Handler } from 'aws-lambda'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import chromium from '@sparticuz/chromium'
import { defaultArgs, launch, Browser, Page } from 'puppeteer-core'

import { EmailPayload, PrintData, PrintPayload } from '@lara/api'

import { getExport, saveAttachments } from './s3.js'
import { createPDF } from './create-pdf.js'

const { IS_OFFLINE, EMAIL_FUNCTION, FRONTEND_URL } = process.env

if (!EMAIL_FUNCTION) {
  throw new Error("Missing env Var: 'EMAIL_FUNCTION'")
}

const lambda = new Lambda({
  region: 'eu-central-1',
  endpoint: IS_OFFLINE ? 'http://localhost:3002' : undefined,
})

const launchBrowser = async (): Promise<Browser> => {
  const headlessMode: boolean | 'shell' = IS_OFFLINE ? true : 'shell'
  const executablePath = await chromium.executablePath()

  const libraryPaths = [join(tmpdir(), 'al2023', 'lib'), dirname(executablePath), process.env.LD_LIBRARY_PATH]
    .filter(Boolean)
    .join(':')

  return launch({
    args: await defaultArgs({
      args: chromium.args,
      headless: headlessMode,
    }),
    executablePath,
    headless: headlessMode,
    acceptInsecureCerts: true,
    env: {
      ...process.env,
      LD_LIBRARY_PATH: libraryPaths,
    },
  })
}

const generateBatch = async ({ userData, reportsData, printTranslations }: PrintData, page: Page): Promise<Buffer> => {
  const zip = new AdmZip()

  for (let index = 0; index < reportsData.length; index++) {
    const reportData = reportsData[index]

    const buffer = await createPDF(reportData, userData, printTranslations, page)

    if (buffer) {
      zip.addFile(reportData.filename, buffer)
    }
  }

  return zip.toBuffer()
}

export const handler: Handler<PrintPayload, 'success' | 'error'> = async (payload) => {
  if (!payload || !payload.printDataHash) {
    return 'error'
  }

  const exportData = await getExport(payload.printDataHash)

  if (!exportData || exportData.reportsData.length === 0) {
    return 'error'
  }

  let browser: Browser | undefined
  const { reportsData, userData, printTranslations, emailTranslations } = exportData

  try {
    browser = await launchBrowser()

    // create empty browser page
    const page = await browser.newPage()

    const isSingleExport = reportsData.length === 1

    let outputFile: Buffer | undefined
    let filename = ''

    if (isSingleExport) {
      const [data] = reportsData

      outputFile = await createPDF(data, userData, printTranslations, page)
      filename = data.filename
    } else {
      outputFile = await generateBatch(exportData, page)
      filename = `batch-export-${new Date().getTime()}.zip`
    }

    if (!outputFile) {
      throw new Error('"generatedReport" is undefined')
    }

    await saveAttachments(filename, outputFile)

    const emailPayload: EmailPayload = {
      emailType: 'reportExport',
      attachments: [{ filename }],
      userData: {
        receiverEmail: userData.receiverEmail,
        receiverName: userData.firstName,
        buttonLink: `${FRONTEND_URL}/archive`,
      },
      translations: emailTranslations,
    }

    await lambda.invoke({
      FunctionName: EMAIL_FUNCTION,
      InvocationType: 'RequestResponse',
      Payload: JSON.stringify(emailPayload),
    })

    return 'success'
  } catch (e) {
    console.error('Error while rendering PDF: ', e)

    await lambda.invoke({
      FunctionName: EMAIL_FUNCTION,
      InvocationType: 'RequestResponse',
      Payload: JSON.stringify({
        emailType: 'error',
        userData,
        translations: emailTranslations,
      }),
    })

    return 'error'
  } finally {
    await browser?.close()
  }
}
